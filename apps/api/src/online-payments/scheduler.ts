import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import type { DB } from '@hos/db';
import { DB_ADMIN } from '../db/db.module.js';
import { runWithTenant } from '../tenancy/tenant-context.js';
import { DepositRuleService } from './deposit-rule.service.js';
import { OnlinePaymentsService } from './online-payments.service.js';

/**
 * Every five minutes (jobs/platform-jobs.ts; off with ONLINE_PAYMENT_SCHEDULER=0), for each business that has asked a guest to pay online or has switched on asking by itself:
 * the round of `OnlinePaymentsService` (what became of payments), then that of `DepositRuleService` (whom to ask and to remind).
 */
@Injectable()
export class OnlinePaymentScheduler {
  private running = false;
  private readonly log = new Logger('OnlinePaymentScheduler');
  constructor(@Inject(DB_ADMIN) private readonly admin: Kysely<DB> | null, @Inject(OnlinePaymentsService) private readonly svc: OnlinePaymentsService, @Inject(DepositRuleService) private readonly rule: DepositRuleService) {}
  async round() {
    if (this.running) return;                                                          // a slow gateway must not pile rounds up
    this.running = true;
    let first: unknown = null; const sum: Record<string, number> = {};
    const add = (r: Record<string, number>) => { for (const [k, v] of Object.entries(r)) sum[k] = (sum[k] ?? 0) + v; };
    try {
      const tenants = (await sql<{ tenant_id: string; asks: boolean }>`
        SELECT x.tenant_id, bool_or(x.asks) AND bool_or(t.status IN ('ACTIVE','TRIALING')) AS asks FROM (
          SELECT DISTINCT tenant_id, automatic AS asks FROM online_payment_request WHERE status <> 'PAID' UNION SELECT tenant_id, true FROM online_deposit_rule WHERE active) x JOIN tenant t ON t.id = x.tenant_id GROUP BY x.tenant_id`.execute(this.admin!)).rows;
      for (const t of tenants) {
        const run = async (fn: () => Promise<Record<string, number>>) => { try { add(await runWithTenant({ tenantId: t.tenant_id, requestId: 'online-payments' }, fn)); } catch (e) { first ??= e; this.log.warn(`round failed for one business: ${(e as Error).message}`); } };
        await run(() => this.svc.round());
        if (t.asks) await run(() => this.rule.round());
      }
    } finally { this.running = false; }
    if (first) throw first;
    return sum;
  }
}
