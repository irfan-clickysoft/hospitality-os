import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Kysely } from 'kysely';
import type { DB } from '@hos/db';
import { DB_ADMIN } from '../db/db.module.js';
import { runWithTenant } from '../tenancy/tenant-context.js';
import { OnlinePaymentsService } from './online-payments.service.js';

/** For every business that has asked a guest to pay online: the round of `OnlinePaymentsService`. A background job runs it every five minutes (jobs/platform-jobs.ts); off with ONLINE_PAYMENT_SCHEDULER=0. */
@Injectable()
export class OnlinePaymentScheduler {
  private running = false;
  private readonly log = new Logger('OnlinePaymentScheduler');
  constructor(@Inject(DB_ADMIN) private readonly admin: Kysely<DB> | null, @Inject(OnlinePaymentsService) private readonly svc: OnlinePaymentsService) {}
  async round() {
    if (this.running) return;                                                          // a slow gateway must not pile rounds up
    this.running = true;
    let first: unknown = null;
    try {
      const tenants = await this.admin!.selectFrom('online_payment_request').select('tenant_id').distinct().where('status', '<>', 'PAID').execute();
      for (const t of tenants) { try { await runWithTenant({ tenantId: t.tenant_id, requestId: 'online-payments' }, () => this.svc.round()); } catch (e) { first ??= e; this.log.warn(`round failed for one business: ${(e as Error).message}`); } }
    } finally { this.running = false; }
    if (first) throw first;
  }
}
