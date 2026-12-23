import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { type BeforeApplicationShutdown, Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import type { DB } from '@hos/db';
import { loadConfig } from '../config.js';
import { DB_ADMIN } from '../db/db.module.js';

export interface Job {
  name: string;
  everyMs: number;
  /** How long after the server starts it runs for the first time; at once if not given. */
  firstMs?: number;
  /** What it did, in numbers: kept as the job's last result. Throwing counts as a failure; it is tried again at the next turn. */
  run(): Promise<Record<string, unknown> | void>;
}

/** A job that has not finished or renewed for this long belongs to a server that died: another one may take it. */
const LEASE_MS = 120_000;
const STOP_WAIT_MS = 8_000;

/**
 * Runs the background jobs. Every server with a job role ticks; the row in platform_job decides who runs, so a job runs once per turn however many servers there are.
 * Runs in the `worker` role and, when no role is set, inside the one server (see config.ts). Never in the `api` role, in tests, or without the platform connection.
 */
@Injectable()
export class JobRunner implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly log = new Logger('Jobs');
  private readonly me = `${hostname()}:${process.pid}:${randomBytes(3).toString('hex')}`;
  private readonly jobs: Job[] = [];
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly ticked = new Map<string, number>();
  private readonly running = new Set<Promise<unknown>>();
  private stopping = false;
  constructor(@Inject(DB_ADMIN) private readonly admin: Kysely<DB> | null) {}

  add(job: Job) {
    if (this.jobs.some((j) => j.name === job.name)) throw new Error(`Job "${job.name}" is defined twice`);
    this.jobs.push(job);
  }
  list(): readonly Job[] { return this.jobs; }

  onApplicationBootstrap() {
    if (process.env.NODE_ENV === 'test' || process.env.VITEST) return;
    const role = loadConfig().role;
    if (role === 'api') { this.log.log('Background jobs are off here (ROLE=api): a server with ROLE=worker must run them'); return; }
    if (!this.admin) {
      if (role === 'worker') throw new Error('ROLE=worker needs DATABASE_URL_ADMIN');
      this.log.warn('Background jobs are off: DATABASE_URL_ADMIN is not set');
      return;
    }
    for (const [k, j] of this.jobs.entries()) this.next(j, j.firstMs ?? 1_000 + k * 250);
    this.log.log(`Background jobs started: ${this.jobs.map((j) => j.name).join(', ')}`);
  }
  /** Lets running jobs finish before the server goes. What is cut off is safe: its transaction is undone and another server takes the job when the lease ends. */
  async beforeApplicationShutdown() {
    this.stopping = true;
    for (const t of this.timers.values()) clearTimeout(t);
    if (this.running.size) await Promise.race([Promise.allSettled([...this.running]), new Promise((r) => setTimeout(r, STOP_WAIT_MS).unref())]);
  }

  private next(job: Job, inMs: number) {
    if (this.stopping) return;
    this.ticked.set(job.name, Date.now());
    const t = setTimeout(() => {
      const p = this.runDue(job).catch((e) => this.log.warn(`${job.name}: could not start: ${message(e)}`)).finally(() => { this.running.delete(p); this.next(job, job.everyMs); });
      this.running.add(p);
    }, inMs);
    t.unref(); this.timers.set(job.name, t);
  }

  /** False when a job of this server has been silent much longer than its turn: something hangs, and the server should be replaced. */
  alive(now = Date.now()): boolean {
    return this.jobs.every((j) => { const at = this.ticked.get(j.name); return at === undefined || now - at < j.everyMs + 15 * 60_000; });
  }

  /** Runs the job if it is due and nobody else has it. `force`: due or not. Returns what happened; a failure is recorded, not thrown. */
  async runDue(job: Job, force = false): Promise<'done' | 'failed' | 'not-due'> {
    const got = await sql`
      INSERT INTO platform_job AS j (name, leased_by, leased_until, last_started_at) VALUES (${job.name}, ${this.me}, now() + ${LEASE_MS} * interval '1 millisecond', now())
      ON CONFLICT (name) DO UPDATE SET leased_by = excluded.leased_by, leased_until = excluded.leased_until, last_started_at = excluded.last_started_at
      WHERE (j.leased_until IS NULL OR j.leased_until < now()) AND (${force} OR j.last_started_at IS NULL OR j.last_started_at <= now() - ${job.everyMs} * interval '1 millisecond')
      RETURNING j.name`.execute(this.admin!);
    if (!got.rows.length) return 'not-due';
    const renew = setInterval(() => void sql`UPDATE platform_job SET leased_until = now() + ${LEASE_MS} * interval '1 millisecond' WHERE name = ${job.name} AND leased_by = ${this.me}`.execute(this.admin!).catch(() => undefined), LEASE_MS / 3);
    renew.unref();
    try {
      const result = (await job.run()) ?? {};
      await sql`UPDATE platform_job SET leased_by = NULL, leased_until = NULL, last_success_at = now(), failures = 0, last_result = ${JSON.stringify(result)}::jsonb WHERE name = ${job.name} AND leased_by = ${this.me}`.execute(this.admin!);
      return 'done';
    } catch (e) {
      this.log.error(`${job.name} failed: ${message(e)}`);
      await sql`UPDATE platform_job SET leased_by = NULL, leased_until = NULL, last_error_at = now(), last_error = ${message(e).slice(0, 500)}, failures = failures + 1 WHERE name = ${job.name} AND leased_by = ${this.me}`.execute(this.admin!);
      return 'failed';
    } finally { clearInterval(renew); }
  }
}
export const message = (e: unknown) => String((e as Error)?.message ?? e);
