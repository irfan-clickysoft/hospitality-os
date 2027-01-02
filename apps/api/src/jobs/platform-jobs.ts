import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import type { DB } from '@hos/db';
import { addDays } from '@hos/domain-types';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { BookingEmails } from '../booking-page/email-sender.js';
import { BookingAddresses } from '../booking-page/hotel-address.js';
import { BookingHoldService } from '../booking-page/holds.js';
import { DB_ADMIN } from '../db/db.module.js';
import { TenantDb } from '../db/tenant-db.js';
import { MailService } from '../mail/mail.service.js';
import { OwnerDigestScheduler } from '../insights/owner-digest.js';
import { ArReminderScheduler } from '../companies/reminders.js';
import { GuestNoticesScheduler } from '../guest-portal/notices.js';
import { HousekeepingEveningScheduler } from '../housekeeping/evening.js';
import { LoyaltyScheduler } from '../loyalty/earning.js';
import { InventoryService } from '../inventory/inventory.service.js';
import { AutoCheckOutScheduler } from '../front-desk/auto-check-out.js';
import { AutomaticNightRunScheduler } from '../night-audit/automatic.js';
import { OnlinePaymentScheduler } from '../online-payments/scheduler.js';
import { RevenueProtectScheduler } from '../revenue-protect/followup.service.js';
import { OutboxRelay } from '../outbox/outbox.relay.js';
import { READER_PREFIX } from '../outbox/readers.js';
import { ReservationsService } from '../reservations/reservations.service.js';
import { HoldsService } from '../reservations/holds.js';
import { runWithTenant } from '../tenancy/tenant-context.js';
import { JobRunner, message } from './job-runner.js';
import { alarmKind, OperationsService } from './operations.js';

const SECOND = 1_000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
/** Delivered events are kept this long, to look into a problem; the bookings, payments and the audit log themselves are kept as before. */
export const KEEP_EVENTS_DAYS = 14;

/** The last alarm email: which alarms it named, and when it went (or was tried). */
interface Mailed { what: string; at: number }

/** The background jobs of the platform. Each works for every business, one after another; one business in trouble does not stop the others. */
@Injectable()
export class PlatformJobs {
  private readonly log = new Logger('Jobs');
  private said = { what: '', at: 0 };
  constructor(
    @Inject(JobRunner) runner: JobRunner, @Inject(DB_ADMIN) private readonly admin: Kysely<DB> | null, @Inject(TenantDb) private readonly tdb: TenantDb, @Inject(CLOCK) private readonly clock: ClockLike,
    @Inject(OutboxRelay) private readonly relay: OutboxRelay, @Inject(ReservationsService) private readonly res: ReservationsService, @Inject(InventoryService) private readonly inv: InventoryService,
    @Inject(OperationsService) private readonly ops: OperationsService, @Inject(OwnerDigestScheduler) digest: OwnerDigestScheduler, @Inject(OnlinePaymentScheduler) online: OnlinePaymentScheduler,
    @Inject(MailService) private readonly mail: MailService, @Inject(HoldsService) private readonly holds: HoldsService, @Inject(RevenueProtectScheduler) rp: RevenueProtectScheduler,
    @Inject(ArReminderScheduler) reminders: ArReminderScheduler,
    @Inject(GuestNoticesScheduler) notices: GuestNoticesScheduler,
    @Inject(HousekeepingEveningScheduler) evening: HousekeepingEveningScheduler,
    @Inject(LoyaltyScheduler) loyalty: LoyaltyScheduler,
    @Inject(BookingHoldService) private readonly webHolds: BookingHoldService, @Inject(BookingEmails) bookingEmails: BookingEmails, @Inject(AutomaticNightRunScheduler) nightRun: AutomaticNightRunScheduler,
    @Inject(BookingAddresses) private readonly addresses: BookingAddresses, @Inject(AutoCheckOutScheduler) autoOut: AutoCheckOutScheduler,
  ) {
    runner.add({ name: 'event-relay', everyMs: 5 * SECOND, run: async () => ({ ...(await this.relay.drain()) }) });
    runner.add({ name: 'expire-holds', everyMs: 30 * SECOND, run: () => this.expireAllHolds() });   // options, and rooms held while a booking was made (A7)
    runner.add({ name: 'expire-web-holds', everyMs: 30 * SECOND, run: () => this.expireWebHolds() });       // the booking page's holds (docs/booking-page.md, step 2)
    runner.add({ name: 'booking-emails', everyMs: 15 * SECOND, run: () => bookingEmails.round() });          // the booking page's emails (docs/booking-page.md, step 5)
    runner.add({ name: 'watch', everyMs: MINUTE, firstMs: MINUTE, run: () => this.watch() });                  // the others first: after a long stop they would all look dead
    if (process.env.ONLINE_PAYMENT_SCHEDULER !== '0') runner.add({ name: 'online-payments', everyMs: 5 * MINUTE, run: () => online.round() });
    if (process.env.REVENUE_PROTECT_SCHEDULER !== '0') runner.add({ name: 'revenue-protect', everyMs: 5 * MINUTE, run: () => rp.round() });
    if (process.env.NIGHT_RUN_SCHEDULER !== '0') runner.add({ name: 'night-run', everyMs: 5 * MINUTE, run: () => nightRun.round() });   // the night audit, at the branches where it runs by itself
    if (process.env.AUTO_CHECKOUT_SCHEDULER !== '0') runner.add({ name: 'auto-check-out', everyMs: 5 * MINUTE, run: () => autoOut.round() });   // guests leaving today whose bill is settled, at the branches that switched it on (J3)
    if (process.env.DIGEST_SCHEDULER !== '0') runner.add({ name: 'owner-digest', everyMs: 10 * MINUTE, run: () => digest.round() });
    if (process.env.AR_REMINDER_SCHEDULER !== '0') runner.add({ name: 'ar-reminders', everyMs: 30 * MINUTE, run: () => reminders.round() });   // payment reminders to companies, in the morning
    if (process.env.GUEST_NOTICES_SCHEDULER !== '0') runner.add({ name: 'guest-notices', everyMs: 30 * MINUTE, run: () => notices.round() });   // special-occasion reminders to the desk; departure emails in the evening
    if (process.env.HK_EVENING_SCHEDULER !== '0') runner.add({ name: 'housekeeping-evening', everyMs: 15 * MINUTE, run: () => evening.round() });   // the turndown list, from each branch's evening time (D4)
    if (process.env.LOYALTY_SCHEDULER !== '0') runner.add({ name: 'loyalty-nightly', everyMs: 30 * MINUTE, run: () => loyalty.round() });   // points for stays that ended and tier moves, once a day from 04:00 (D9)
    runner.add({ name: 'inventory-check', everyMs: HOUR, run: () => this.checkInventory() });
    runner.add({ name: 'event-cleanup', everyMs: HOUR, run: () => this.cleanEvents() });
    runner.add({ name: 'hotel-addresses', everyMs: HOUR, firstMs: 5 * MINUTE, run: () => this.recheckAddresses() });   // hotels' own addresses that are LIVE, checked again (D-106)
  }

  /** Does `fn` for each business in turn; the first error is thrown once all are done. */
  private async each(job: string, tenantIds: string[], fn: () => Promise<void>) {
    let first: unknown = null;
    for (const tenantId of tenantIds) {
      try { await runWithTenant({ tenantId, requestId: `job:${job}` }, fn); }
      catch (e) { first ??= e; this.log.warn(`${job}: business ${tenantId}: ${message(e)}`); }
    }
    if (first) throw first;
  }

  /**
   * Every hour: each hotel's own address that is LIVE is checked again. One whose name no longer points to the system goes back to waiting
   * for its records on the second such check an hour apart, so that the system's links stop sending guests there (booking-page/hotel-address.ts).
   */
  async recheckAddresses() {
    const live = (await sql<{ tenant_id: string }>`SELECT tenant_id FROM booking_domain WHERE status = 'LIVE' ORDER BY tenant_id`.execute(this.admin!)).rows;
    const seen: Record<string, number> = {};
    await this.each('hotel-addresses', live.map((t) => t.tenant_id), async () => { const r = await this.addresses.recheck(); seen[r] = (seen[r] ?? 0) + 1; });
    return { checked: live.length, ...seen };
  }

  /** Both kinds of hold: an option that cannot expire must not keep the rooms held while a booking was made from going back on sale, or the other way round. */
  async expireAllHolds() {
    let first: unknown = null, options = { expired: 0, waiting: 0 }, sessionHolds = 0;
    try { options = await this.expireHolds(); } catch (e) { first = e; }
    try { sessionHolds = (await this.expireSessionHolds()).released; } catch (e) { first ??= e; }
    if (first) throw first;
    return { ...options, sessionHolds };
  }

  /** Holds whose time has run out give their rooms back to sale, within a minute. */
  async expireHolds() {
    const due = (await sql<{ tenant_id: string }>`SELECT DISTINCT tenant_id FROM reservation WHERE status = 'OPTION' AND option_expires_at <= ${new Date(this.clock.now())}`.execute(this.admin!)).rows;
    let expired = 0, waiting = 0;
    await this.each('expire-holds', due.map((t) => t.tenant_id), async () => { const r = await this.res.expireOptions(); expired += r.expired; waiting += r.waiting; });
    return { expired, waiting };
  }

  /** The booking page's holds whose time has run out give their rooms back, within a minute (docs/booking-page.md, step 2). */
  async expireWebHolds() {
    const now = this.clock.now();
    // also the businesses with a visitor's hashed address to forget (a day after their hold ended), though none of their holds is due
    const due = (await sql<{ tenant_id: string }>`SELECT DISTINCT tenant_id FROM booking_hold WHERE (status = 'ACTIVE' AND expires_at <= ${new Date(now)})
      OR (visitor IS NOT NULL AND status <> 'ACTIVE' AND ended_at < ${new Date(now - 86_400_000)})`.execute(this.admin!)).rows;
    // who was counted on a booking page two days ago and before is no longer needed: each day's count is kept, not who made it
    await sql`DELETE FROM booking_page_seen WHERE day < ${addDays(new Date(now).toISOString().slice(0, 10), -2)}`.execute(this.admin!);
    let expired = 0;
    await this.each('expire-web-holds', due.map((t) => t.tenant_id), async () => { expired += (await this.webHolds.expire()).expired; });
    return { expired };
  }

  /** Rooms held for a few minutes while someone made a booking that was never made go back on sale (A7). */
  async expireSessionHolds() {
    const lapsed = (await sql<{ tenant_id: string }>`SELECT DISTINCT tenant_id FROM inventory_session_hold WHERE released_at IS NULL AND expires_at <= ${new Date(this.clock.now())}`.execute(this.admin!)).rows;
    let released = 0;
    await this.each('expire-session-holds', lapsed.map((t) => t.tenant_id), async () => { released += await this.holds.expireDue(); });
    return { released };
  }

  /** Every hour: do the room counts still agree with the bookings, blocks and rooms? Differences are reported, never repaired silently. */
  async checkInventory() {
    const tenants = (await this.admin!.selectFrom('tenant').select('id').where('status', 'in', ['ACTIVE', 'TRIALING']).execute()).map((t) => t.id);
    let properties = 0, differences = 0, oversold = 0, bypassed = 0;
    await this.each('inventory-check', tenants, async () => {
      const live = await this.tdb.tx((trx) => trx.selectFrom('property').select('id').where('status', '=', 'LIVE').orderBy('id').execute());
      for (const p of live) {
        const { wrong, oversold: over, outside: ledger } = await this.tdb.tx((trx) => this.inv.countProblems(trx, p.id));
        properties++; differences += wrong.length; oversold += over; bypassed += ledger.length;
        if (wrong.length) this.log.error(`inventory-check: property ${p.id}: ${wrong.slice(0, 5).map((i) => `${i.kind} ${i.date ?? ''} ${i.detail}`).join(' | ')}`);
        if (ledger.length) this.log.error(`inventory-check: property ${p.id}: changed outside the inventory service: ${ledger.slice(0, 5).map((l) => `${l.date} ${l.detail}`).join(' | ')}`);
      }
    });
    return { properties, differences, oversold, bypassed };
  }

  /** Delivered events older than two weeks, and the receipts of events that are gone. Waiting and parked events are never deleted. */
  async cleanEvents(batch = 5_000) {
    const wipe = async (q: () => Promise<{ numAffectedRows?: bigint }>) => { let n = 0; for (let k = 0; k < 200; k++) { const d = Number((await q()).numAffectedRows ?? 0n); n += d; if (d < batch) break; } return n; };
    const events = await wipe(() => sql`DELETE FROM outbox_event WHERE seq IN (SELECT seq FROM outbox_event WHERE published_at < now() - ${KEEP_EVENTS_DAYS} * interval '1 day' ORDER BY published_at LIMIT ${batch})`.execute(this.admin!));
    const receipts = await wipe(() => sql`DELETE FROM inbox_receipt WHERE (tenant_id, consumer, event_id) IN (SELECT r.tenant_id, r.consumer, r.event_id FROM inbox_receipt r
      WHERE r.consumer LIKE ${`${READER_PREFIX}%`} AND r.received_at < now() - ${KEEP_EVENTS_DAYS} * interval '1 day' AND NOT EXISTS (SELECT 1 FROM outbox_event e WHERE e.tenant_id = r.tenant_id AND e.id = r.event_id) LIMIT ${batch})`.execute(this.admin!));
    return { events, receipts };
  }

  /** Says loudly in the log what needs a person: when it changes, and once an hour while it lasts. */
  async watch() {
    const n = await this.ops.numbers(), alarms = this.ops.alarms({ ...n, jobs: n.jobs.filter((j) => j.name !== 'watch') }), kinds = alarms.map(alarmKind).sort().join(','), now = Date.now();
    if (alarms.length && (kinds !== this.said.what || now - this.said.at > HOUR)) { for (const a of alarms) this.log.error(`ALARM ${a}`); this.said = { what: kinds, at: now }; }
    if (!alarms.length && this.said.what) { this.log.log('ALARM cleared: background work is back to normal'); this.said = { what: '', at: now }; }
    return { alarms: alarms.length, mailed: await this.mailAlarms(alarms, kinds, n.jobs.find((j) => j.name === 'watch')?.result.mailed as Mailed | undefined, now) };
  }

  /**
   * The same by email, to whoever looks after the system (ALARM_EMAIL): when it changes, once a day while it lasts, and when it is over. Never more than one email in 15 minutes.
   * What was sent last is kept with the job, so a restart or another server does not send it again.
   */
  private async mailAlarms(alarms: string[], kinds: string, last: Mailed = { what: '', at: 0 }, now: number): Promise<Mailed> {
    const to = (process.env.ALARM_EMAIL ?? '').trim(), { configured, from } = this.mail.status();
    if (!to || !configured || !from || now - last.at < 15 * MINUTE || (kinds === last.what && (!kinds || now - last.at < DAY))) return last;
    try {
      await this.mail.transport.send({ from, fromName: 'Stay360', replyTo: null, to, subject: alarms.length ? `Stay360 needs attention: ${kinds.replaceAll(',', ', ')}` : 'Stay360: all clear again',
        text: alarms.length ? `${alarms.map((a) => `- ${a}`).join('\n')}\n\nWhat each one means and what to do: docs/hosting.md, "Alarms". This is sent when something changes, and once a day while it lasts.` : 'The background work is back to normal. Nothing needs attention now.' });
      return { what: kinds, at: now };
    } catch (e) { this.log.warn(`The alarm email could not be sent: ${message(e)}`); return { what: last.what, at: now }; }
  }
}
