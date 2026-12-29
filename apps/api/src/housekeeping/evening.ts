import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Kysely } from 'kysely';
import type { DB } from '@hos/db';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { DB_ADMIN } from '../db/db.module.js';
import { TenantDb } from '../db/tenant-db.js';
import { runWithTenant } from '../tenancy/tenant-context.js';
import { HousekeepingService } from './housekeeping.service.js';

/**
 * Phase 2, work package D4, slice 2 (docs/opera-gap-analysis/03-phase-2-plan.md): the evening turndown list (12.10). From the time each branch sets
 * (18:00 unless changed) until 23:00 at the branch, every round adds a turndown task for each room in the house that has none yet today; a guest who
 * checks in later is picked up by the next round. Only on the branch's own business day, so a night audit run early does not bring tomorrow's list.
 */
@Injectable()
export class HousekeepingEveningScheduler {
  private readonly log = new Logger('HousekeepingEvening');
  constructor(@Inject(DB_ADMIN) private readonly admin: Kysely<DB> | null, @Inject(TenantDb) private readonly tdb: TenantDb, @Inject(HousekeepingService) private readonly hk: HousekeepingService,
    @Inject(CLOCK) private readonly clock: ClockLike) {}

  /** The date and the time of day at the branch, as YYYY-MM-DD and HH:MM. */
  private local(tz: string) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
      .formatToParts(new Date(this.clock.now())).map((x) => [x.type, x.value]));
    return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${String(Number(parts.hour) % 24).padStart(2, '0')}:${parts.minute}` };
  }

  /** One round for this business's live branches that have turndown on. */
  async roundForTenant() {
    const props = await this.tdb.tx((trx) => trx.selectFrom('property').select(['id', 'timezone', 'business_date', 'hk_turndown_at']).where('status', '=', 'LIVE').where('hk_turndown', '<>', 'OFF').execute());
    let made = 0;
    for (const p of props) {
      const now = this.local(p.timezone);
      if (now.date !== String(p.business_date) || now.time < String(p.hk_turndown_at).slice(0, 5) || now.time >= '23:00') continue;
      try { made += (await this.tdb.tx((trx) => this.hk.turndownIn(trx, p.id))).made; } catch (e) { this.log.warn(`turndown at ${p.id}: ${(e as Error).message}`); }
    }
    return made;
  }

  async round() {
    const tenants = await this.admin!.selectFrom('tenant').select('id').where('status', 'in', ['ACTIVE', 'TRIALING']).execute();
    const total = { businesses: 0, turndowns: 0 };
    for (const t of tenants) {
      try { total.turndowns += await runWithTenant({ tenantId: t.id, requestId: 'housekeeping-evening' }, () => this.roundForTenant()); total.businesses++; }
      catch (e) { this.log.warn(`business ${t.id}: ${(e as Error).message}`); }
    }
    return total;
  }
}
