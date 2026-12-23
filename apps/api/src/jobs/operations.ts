import { timingSafeEqual } from 'node:crypto';
import { Controller, Get, Headers, Inject, Injectable, NotFoundException, Res, UnauthorizedException } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { sql, type Kysely } from 'kysely';
import type { DB } from '@hos/db';
import { Public } from '../authz/decorators.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { DB_ADMIN } from '../db/db.module.js';
import { holdHasMoney } from '../reservations/hold-money.js';
import { JobRunner } from './job-runner.js';

export interface JobState { name: string; everyMs: number; sinceSuccessS: number | null; failures: number; lastError: string | null; result: Record<string, unknown> }
export interface OperationsNumbers {
  events: { pending: number; oldestS: number; parked: number };
  holds: { overdue: number; oldestS: number; waitingForStaff: number };
  jobs: JobState[];
}
const EVENTS_LATE_S = 300, HOLDS_LATE_S = 120;
/** An alarm without its numbers, which change every minute: "HOLDS_LATE", "JOB_SILENT inventory-check". */
export const alarmKind = (a: string) => a.split(' ').slice(0, a.startsWith('JOB_') ? 2 : 1).join(' ');

/** How the background work of the whole platform is doing, in numbers only: no guest, booking or hotel appears here. */
@Injectable()
export class OperationsService {
  constructor(@Inject(DB_ADMIN) private readonly admin: Kysely<DB> | null, @Inject(JobRunner) private readonly runner: JobRunner, @Inject(CLOCK) private readonly clock: ClockLike) {}

  async numbers(): Promise<OperationsNumbers> {
    if (!this.admin) throw new Error('Operations numbers require DATABASE_URL_ADMIN');
    const now = new Date(this.clock.now());
    const [ev, h, jobs] = await Promise.all([
      sql<{ pending: number; oldest: number; parked: number }>`SELECT (SELECT count(*)::int FROM outbox_event WHERE published_at IS NULL AND dead_lettered_at IS NULL) AS pending,
        (SELECT coalesce(extract(epoch FROM now() - min(created_at)), 0)::int FROM outbox_event WHERE published_at IS NULL AND dead_lettered_at IS NULL) AS oldest,
        (SELECT count(*)::int FROM outbox_event WHERE dead_lettered_at IS NOT NULL AND published_at IS NULL) AS parked`.execute(this.admin),
      sql<{ overdue: number; oldest: number; waiting: number }>`SELECT count(*) FILTER (WHERE NOT x.money)::int AS overdue, coalesce(extract(epoch FROM ${now}::timestamptz - min(x.option_expires_at) FILTER (WHERE NOT x.money)), 0)::int AS oldest, count(*) FILTER (WHERE x.money)::int AS waiting
        FROM (SELECT r.option_expires_at, ${holdHasMoney(now)} AS money FROM reservation r WHERE r.status = 'OPTION' AND r.option_expires_at <= ${now}) x`.execute(this.admin),
      sql<{ name: string; since: number | null; failures: number; last_error: string | null; last_result: Record<string, unknown> | null }>`SELECT name, extract(epoch FROM now() - coalesce(last_success_at, created_at))::int AS since, failures, last_error, last_result FROM platform_job`.execute(this.admin),
    ]);
    return {
      events: { pending: ev.rows[0]!.pending, oldestS: ev.rows[0]!.oldest, parked: ev.rows[0]!.parked },
      holds: { overdue: h.rows[0]!.overdue, oldestS: h.rows[0]!.oldest, waitingForStaff: h.rows[0]!.waiting },
      jobs: this.runner.list().map((j) => { const r = jobs.rows.find((x) => x.name === j.name); return { name: j.name, everyMs: j.everyMs, sinceSuccessS: r?.since ?? null, failures: r?.failures ?? 0, lastError: r?.last_error ?? null, result: r?.last_result ?? {} }; }),
    };
  }

  /** What needs a person now. Each line starts with a fixed word, so a log alarm can be set on it. */
  alarms(n: OperationsNumbers): string[] {
    const out: string[] = [];
    if (n.events.oldestS > EVENTS_LATE_S) out.push(`EVENTS_LATE ${n.events.pending} event(s) are waiting, the oldest for ${n.events.oldestS} s`);
    if (n.events.parked > 0) out.push(`EVENTS_PARKED ${n.events.parked} event(s) gave up and wait for a person (cli/events.js parked)`);
    if (n.holds.oldestS > HOLDS_LATE_S) out.push(`HOLDS_LATE ${n.holds.overdue} hold(s) have run out but still keep their rooms, the oldest for ${n.holds.oldestS} s`);
    for (const j of n.jobs) {
      if (j.failures >= 3) out.push(`JOB_FAILING ${j.name} failed ${j.failures} times in a row: ${j.lastError ?? ''}`);
      else if (j.sinceSuccessS !== null && j.sinceSuccessS * 1000 > Math.max(3 * j.everyMs, 10 * 60_000)) out.push(`JOB_SILENT ${j.name} last finished ${j.sinceSuccessS} s ago`);
      if (Number(j.result.differences ?? 0) > 0) out.push(`COUNTS_DIFFER ${String(j.result.differences)} night(s) where the room counts disagree with the bookings`);
      if (Number(j.result.bypassed ?? 0) > 0) out.push(`COUNTS_BYPASSED ${String(j.result.bypassed)} night(s) whose room counts were changed outside the inventory service`);
    }
    return out;
  }

  /** For Setup check: which background work is not running as it should, by kind only. Room counts are left out, each hotel sees its own. Empty: all is well. */
  async troubles(): Promise<string[]> {
    if (!this.admin) return ['JOBS_OFF'];
    const n = await this.numbers(); if (n.jobs.every((j) => j.sinceSuccessS === null)) return ['JOBS_OFF'];
    return this.alarms(n).map(alarmKind).filter((k) => !k.startsWith('COUNTS_'));
  }

  /** Prometheus text format. */
  async metrics(): Promise<string> {
    const n = await this.numbers(); const out: string[] = [];
    const gauge = (name: string, help: string, rows: Array<[string, number | null]>) => { out.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`); for (const [labels, v] of rows) if (v !== null) out.push(`${name}${labels} ${v}`); };
    gauge('stay360_events_pending', 'Events not yet handed to their readers', [['', n.events.pending]]);
    gauge('stay360_events_oldest_pending_seconds', 'Age of the oldest waiting event', [['', n.events.oldestS]]);
    gauge('stay360_events_parked', 'Events that gave up and wait for a person', [['', n.events.parked]]);
    gauge('stay360_holds_overdue', 'Holds past their end that still keep rooms', [['', n.holds.overdue]]);
    gauge('stay360_holds_oldest_overdue_seconds', 'How long the oldest of them is past its end', [['', n.holds.oldestS]]);
    gauge('stay360_holds_waiting_for_staff', 'Holds past their end that are kept because the guest has paid something', [['', n.holds.waitingForStaff]]);
    gauge('stay360_job_seconds_since_success', 'Time since the job last finished', n.jobs.map((j) => [`{job="${j.name}"}`, j.sinceSuccessS]));
    gauge('stay360_job_failures_in_a_row', 'Failures since the last success', n.jobs.map((j) => [`{job="${j.name}"}`, j.failures]));
    const inv = n.jobs.find((j) => j.name === 'inventory-check')?.result ?? {};
    gauge('stay360_inventory_differences', 'Nights where the room counts disagree with the bookings, at the last check', [['', Number(inv.differences ?? 0)]]);
    gauge('stay360_alarms', 'Things that need a person now', [['', this.alarms(n).length]]);
    return `${out.join('\n')}\n`;
  }
}

/** For the monitoring system, not for people. Answers only where METRICS_TOKEN is set, and only to whoever sends it. */
@Public()
@Controller()
export class MetricsController {
  constructor(@Inject(OperationsService) private readonly ops: OperationsService) {}
  @Get('metrics')
  async metrics(@Headers('authorization') auth: string | undefined, @Res({ passthrough: true }) reply: FastifyReply) {
    const want = process.env.METRICS_TOKEN;
    if (!want) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Not found' });
    const a = Buffer.from(auth ?? ''), b = Buffer.from(`Bearer ${want}`);
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw new UnauthorizedException({ code: 'UNAUTHENTICATED', message: 'Send the metrics token' });
    reply.header('content-type', 'text/plain; version=0.0.4; charset=utf-8').header('cache-control', 'no-store');
    return this.ops.metrics();
  }
}
