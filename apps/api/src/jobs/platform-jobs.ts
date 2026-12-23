import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import type { DB } from '@hos/db';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { DB_ADMIN } from '../db/db.module.js';
import { TenantDb } from '../db/tenant-db.js';
import { OwnerDigestScheduler } from '../insights/owner-digest.js';
import { InventoryService } from '../inventory/inventory.service.js';
import { OnlinePaymentScheduler } from '../online-payments/scheduler.js';
import { OutboxRelay } from '../outbox/outbox.relay.js';
import { READER_PREFIX } from '../outbox/readers.js';
import { ReservationsService } from '../reservations/reservations.service.js';
import { runWithTenant } from '../tenancy/tenant-context.js';
import { JobRunner, message } from './job-runner.js';
import { OperationsService } from './operations.js';

const SECOND = 1_000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE;
/** Delivered events are kept this long, to look into a problem; the bookings, payments and the audit log themselves are kept as before. */
export const KEEP_EVENTS_DAYS = 14;

/** The background jobs of the platform. Each works for every business, one after another; one business in trouble does not stop the others. */
@Injectable()
export class PlatformJobs {
  private readonly log = new Logger('Jobs');
  private said = { what: '', at: 0 };
  constructor(
    @Inject(JobRunner) runner: JobRunner, @Inject(DB_ADMIN) private readonly admin: Kysely<DB> | null, @Inject(TenantDb) private readonly tdb: TenantDb, @Inject(CLOCK) private readonly clock: ClockLike,
    @Inject(OutboxRelay) private readonly relay: OutboxRelay, @Inject(ReservationsService) private readonly res: ReservationsService, @Inject(InventoryService) private readonly inv: InventoryService,
    @Inject(OperationsService) private readonly ops: OperationsService, @Inject(OwnerDigestScheduler) digest: OwnerDigestScheduler, @Inject(OnlinePaymentScheduler) online: OnlinePaymentScheduler,
  ) {
    runner.add({ name: 'event-relay', everyMs: 5 * SECOND, run: async () => ({ ...(await this.relay.drain()) }) });
    runner.add({ name: 'expire-holds', everyMs: 30 * SECOND, run: () => this.expireHolds() });
    runner.add({ name: 'watch', everyMs: MINUTE, run: () => this.watch() });
    if (process.env.ONLINE_PAYMENT_SCHEDULER !== '0') runner.add({ name: 'online-payments', everyMs: 5 * MINUTE, run: () => online.round() });
    if (process.env.DIGEST_SCHEDULER !== '0') runner.add({ name: 'owner-digest', everyMs: 10 * MINUTE, run: () => digest.round() });
    runner.add({ name: 'inventory-check', everyMs: HOUR, run: () => this.checkInventory() });
    runner.add({ name: 'event-cleanup', everyMs: HOUR, run: () => this.cleanEvents() });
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

  /** Holds whose time has run out give their rooms back to sale, within a minute. */
  async expireHolds() {
    const due = (await sql<{ tenant_id: string }>`SELECT DISTINCT tenant_id FROM reservation WHERE status = 'OPTION' AND option_expires_at <= ${new Date(this.clock.now())}`.execute(this.admin!)).rows;
    let expired = 0, waiting = 0;
    await this.each('expire-holds', due.map((t) => t.tenant_id), async () => { const r = await this.res.expireOptions(); expired += r.expired; waiting += r.waiting; });
    return { expired, waiting };
  }

  /** Every hour: do the room counts still agree with the bookings, blocks and rooms? Differences are reported, never repaired silently. */
  async checkInventory() {
    const tenants = (await this.admin!.selectFrom('tenant').select('id').where('status', 'in', ['ACTIVE', 'TRIALING']).execute()).map((t) => t.id);
    let properties = 0, differences = 0, oversold = 0, bypassed = 0;
    await this.each('inventory-check', tenants, async () => {
      const live = await this.tdb.tx((trx) => trx.selectFrom('property').select('id').where('status', '=', 'LIVE').orderBy('id').execute());
      for (const p of live) {
        const [issues, ledger] = await this.tdb.tx(async (trx) => [await this.inv.checkInvariants(trx, p.id), await this.inv.checkLedger(trx, p.id)] as const);
        const wrong = issues.filter((i) => i.kind !== 'OVERSOLD');                    // more sold than there is can be on purpose; the counts agree
        properties++; differences += wrong.length; oversold += issues.length - wrong.length; bypassed += ledger.length;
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
    const alarms = this.ops.alarms(await this.ops.numbers()); const kinds = alarms.map((a) => a.split(' ').slice(0, 2).join(' ')).sort().join(','); const now = Date.now();
    if (alarms.length && (kinds !== this.said.what || now - this.said.at > HOUR)) { for (const a of alarms) this.log.error(`ALARM ${a}`); this.said = { what: kinds, at: now }; }
    if (!alarms.length && this.said.what) { this.log.log('ALARM cleared: background work is back to normal'); this.said = { what: '', at: now }; }
    return { alarms: alarms.length };
  }
}
