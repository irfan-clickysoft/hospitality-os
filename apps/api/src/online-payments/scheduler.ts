import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import type { Kysely } from 'kysely';
import type { DB } from '@hos/db';
import { DB_ADMIN } from '../db/db.module.js';
import { runWithTenant } from '../tenancy/tenant-context.js';
import { OnlinePaymentsService } from './online-payments.service.js';

/** Every five minutes, for every business that has asked a guest to pay online: the round of `OnlinePaymentsService`. Off in tests and with ONLINE_PAYMENT_SCHEDULER=0. */
@Injectable()
export class OnlinePaymentScheduler implements OnApplicationBootstrap, OnApplicationShutdown {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private readonly log = new Logger('OnlinePaymentScheduler');
  constructor(@Inject(DB_ADMIN) private readonly admin: Kysely<DB> | null, @Inject(OnlinePaymentsService) private readonly svc: OnlinePaymentsService) {}
  onApplicationBootstrap() {
    if (!this.admin || process.env.NODE_ENV === 'test' || process.env.VITEST || process.env.ONLINE_PAYMENT_SCHEDULER === '0') return;
    this.timer = setInterval(() => void this.round(), 5 * 60_000); this.timer.unref();
  }
  onApplicationShutdown() { if (this.timer) clearInterval(this.timer); }
  async round() {
    if (this.running) return;                                                          // a slow gateway must not pile rounds up
    this.running = true;
    try {
      const tenants = await this.admin!.selectFrom('online_payment_request').select('tenant_id').distinct().where('status', '<>', 'PAID').execute();
      for (const t of tenants) { try { await runWithTenant({ tenantId: t.tenant_id, requestId: 'online-payments' }, () => this.svc.round()); } catch (e) { this.log.warn(`round failed for one business: ${(e as Error).message}`); } }
    } catch (e) { this.log.warn(`round failed: ${(e as Error).message}`); } finally { this.running = false; }
  }
}
