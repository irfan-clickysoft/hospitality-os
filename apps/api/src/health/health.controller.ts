import { Controller, Get, Inject, ServiceUnavailableException } from '@nestjs/common';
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

  /** Readiness: dependencies reachable; on a worker also that none of its jobs hangs. */
  @Get('readyz')
  async readyz() {
    await sql`SELECT 1`.execute(this.db);
    if (this.worker && !this.jobs.alive()) throw new ServiceUnavailableException({ code: 'JOBS_STUCK', message: 'A background job has stopped answering' });
    return { status: 'ready', db: 'ok' };
  }
}
