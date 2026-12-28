import { Controller, Get, Header, Inject, Req, ServiceUnavailableException } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { Public } from '../authz/decorators.js';
import { sql, type Kysely } from 'kysely';
import type { DB } from '@hos/db';
import { loadConfig } from '../config.js';
import { DB_APP } from '../db/db.module.js';
import { JobRunner } from '../jobs/job-runner.js';

@Public()
@Controller()
export class HealthController {
  private readonly worker = loadConfig().role === 'worker';
  constructor(@Inject(DB_APP) private readonly db: Kysely<DB>, @Inject(JobRunner) private readonly jobs: JobRunner) {}

  /** Liveness: process is up. */
  @Get('healthz')
  healthz() { return { status: 'ok' }; }

  /**
   * The address this server records for whoever asks: a person setting up the server opens it from a phone on mobile data and compares it with
   * the phone's own address. If it shows the address of a proxy in front instead, every visitor looks the same, and the booking page's limits
   * would hold back all of them at once (docs/hosting.md). Only the asker's own address is shown.
   */
  @Get('v1/health/address') @Header('Cache-Control', 'no-store')
  address(@Req() req: FastifyRequest) { return { address: req.ip }; }

  /** Readiness: dependencies reachable; on a worker also that none of its jobs hangs. */
  @Get('readyz')
  async readyz() {
    await sql`SELECT 1`.execute(this.db);
    if (this.worker && !this.jobs.alive()) throw new ServiceUnavailableException({ code: 'JOBS_STUCK', message: 'A background job has stopped answering' });
    return { status: 'ready', db: 'ok' };
  }
}
