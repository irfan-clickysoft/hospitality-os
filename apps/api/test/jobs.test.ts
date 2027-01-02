import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { sql } from 'kysely';
import { withTenant } from '@hos/db';
import { loadConfig } from '../src/config.js';
import { JobRunner, type Job } from '../src/jobs/job-runner.js';
import { OperationsService } from '../src/jobs/operations.js';
import { MailService } from '../src/mail/mail.service.js';
import { PlatformJobs } from '../src/jobs/platform-jobs.js';
import { backoffMs, OutboxRelay, type OutboxRecord } from '../src/outbox/outbox.relay.js';
import { OutboxService } from '../src/outbox/outbox.service.js';
import { parkedEvents, retryParked } from '../src/outbox/parked.js';
import { EventReaders } from '../src/outbox/readers.js';
import { InboxService } from '../src/outbox/inbox.service.js';
import { TenantDb } from '../src/db/tenant-db.js';
import { runWithTenant } from '../src/tenancy/tenant-context.js';
import { adminDb, appDb, createTestApp, provision, testClock } from './harness.js';
import { hotel } from './hotel.js';

let app: NestFastifyApplication; let T: Awaited<ReturnType<typeof provision>>, B: Awaited<ReturnType<typeof provision>>;
beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'jobs-a'); B = await provision(app, 'jobs-b'); });
afterAll(async () => { delete process.env.METRICS_TOKEN; testClock.reset(); await app.close(); });
beforeEach(async () => { testClock.reset(); await sql`UPDATE outbox_event SET published_at = now() WHERE published_at IS NULL`.execute(adminDb); await adminDb.deleteFrom('platform_job').execute().catch(() => sql`UPDATE platform_job SET leased_by = NULL, leased_until = NULL, last_started_at = NULL, failures = 0, last_result = '{}', last_success_at = now()`.execute(adminDb)); });

const publish = (t: { tenantId: string }, aggregateId: string, eventType = 'Thing', payload: object = {}) =>
  runWithTenant({ tenantId: t.tenantId }, () => withTenant(appDb, t.tenantId, (trx) => app.get(OutboxService).publish(trx, { aggregateType: 'thing', aggregateId, eventType, payload })));
const row = (aggregateId: string) => sql<{ attempts: number; wait: number; published: boolean; parked: boolean; last_error: string | null }>`SELECT attempts, extract(epoch FROM next_attempt_at - now())::float AS wait, published_at IS NOT NULL AS published, dead_lettered_at IS NOT NULL AS parked, last_error FROM outbox_event WHERE aggregate_id = ${aggregateId} ORDER BY seq`.execute(adminDb).then((r) => r.rows);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('events reach their readers', () => {
  const readers = () => new EventReaders(app.get(TenantDb), app.get(InboxService));

  it('each reader gets the types it asked for, in the event’s own business, once — also when the event comes again', async () => {
    const rs = readers(); const seen: string[] = [];
    rs.register({ name: 'names', events: ['Named'], read: async (trx, e) => { const t = await trx.selectFrom('tenant').select('name').execute(); seen.push(`${e.aggregateId}:${t.map((x) => x.name).join()}`); } });
    expect(() => rs.register({ name: 'names', events: [], read: async () => undefined })).toThrow(/already registered/);
    await publish(T, 'n1', 'Named'); await publish(B, 'n2', 'Named'); await publish(T, 'n3', 'Other');
    const relay = new OutboxRelay(adminDb, rs); expect(await relay.drain()).toEqual({ dispatched: 3, failed: 0, deadLettered: 0 });
    expect(seen).toEqual(['n1:jobs-a', 'n2:jobs-b']);
    await sql`UPDATE outbox_event SET published_at = NULL WHERE aggregate_id = 'n1'`.execute(adminDb);          // as if the server had died before it noted the delivery
    await relay.drain(); expect(seen).toHaveLength(2);
  });

  it('a reader that fails leaves nothing behind, waits longer each time, holds back only later events of the same thing, and gives up in the end', async () => {
    const rs = readers(); let broken = true; const seen: string[] = [];
    rs.register({ name: 'fragile', events: ['Thing'], read: async (trx, e) => { await trx.insertInto('audit_log').values({ tenant_id: e.tenantId, actor_type: 'SYSTEM', action: 'fragile.read', resource_type: 'thing', resource_id: e.aggregateId }).execute(); if (broken && e.aggregateId === 'bad') throw new Error('gateway down'); seen.push(`${e.aggregateId}${(e.payload as { n?: number }).n ?? ''}`); } });
    for (const [a, n] of [['bad', 1], ['bad', 2], ['fine', 1]] as const) await publish(T, a, 'Thing', { n });
    const relay = new OutboxRelay(adminDb, rs, 3);
    expect(await relay.drain()).toEqual({ dispatched: 1, failed: 1, deadLettered: 0 }); expect(seen).toEqual(['fine1']);
    let [first, second] = await row('bad'); expect(first).toMatchObject({ attempts: 1, published: false, last_error: 'gateway down' }); expect(first!.wait).toBeGreaterThan(8); expect(first!.wait).toBeLessThan(12.5); expect(second!.attempts).toBe(0);
    expect((await relay.drain()).failed).toBe(0);                                                             // not due yet, and the later one waits behind it
    const due = () => sql`UPDATE outbox_event SET next_attempt_at = now() WHERE aggregate_id = 'bad'`.execute(adminDb);
    await due(); await relay.drainOnce(); [first] = await row('bad'); expect(first!.attempts).toBe(2); expect(first!.wait).toBeGreaterThan(18);
    const traces = async () => (await adminDb.selectFrom('audit_log').select('id').where('action', '=', 'fragile.read').where('resource_id', '=', 'bad').execute()).length;
    expect(await traces()).toBe(0);
    await due(); await relay.drainOnce(); [first] = await row('bad'); expect(first).toMatchObject({ attempts: 3, parked: true });
    broken = false; await relay.drain(); expect(seen).toEqual(['fine1', 'bad2']);                              // once parked it no longer stands in the way
    expect(app.get(OperationsService).alarms(await app.get(OperationsService).numbers()).some((a) => a.startsWith('EVENTS_PARKED'))).toBe(true);
    const parked = (await parkedEvents(adminDb)).filter((p) => p.tenant_id === T.tenantId); expect(parked).toMatchObject([{ event_type: 'Thing', attempts: 3, last_error: 'gateway down' }]);
    expect(await retryParked(adminDb, [parked[0]!.id])).toBe(1); expect(await retryParked(adminDb, 'all')).toBe(0);
    await relay.drain(); expect(seen).toEqual(['fine1', 'bad2', 'bad1']); expect(await traces()).toBe(2);
  });

  it('the waiting time doubles from ten seconds and stops at an hour', () => {
    for (const [n, s] of [[1, 10], [2, 20], [3, 40], [6, 320], [9, 2560], [10, 3600], [40, 3600]] as const) for (let k = 0; k < 20; k++) { const w = backoffMs(n) / 1000; expect(w).toBeGreaterThanOrEqual(s); expect(w).toBeLessThanOrEqual(s * 1.2 + 0.001); }
  });

  it('several relays at once keep the order of each thing and hand every event over once', async () => {
    for (let n = 0; n < 15; n++) for (const a of ['r1', 'r2', 'r3', 'r4']) await publish(T, a, 'Ordered', { n });
    const seen: Array<[string, number]> = []; const d = { dispatch: async (e: OutboxRecord) => { await pause(Math.random() * 4); seen.push([e.aggregateId, (e.payload as { n: number }).n]); } };
    const relays = [1, 2, 3].map(() => new OutboxRelay(adminDb, d));
    for (let k = 0; k < 60 && seen.length < 60; k++) await Promise.all(relays.map((r) => r.drainOnce(7)));
    for (const a of ['r1', 'r2', 'r3', 'r4']) expect(seen.filter((s) => s[0] === a).map((s) => s[1]), a).toEqual(Array.from({ length: 15 }, (_, n) => n));
  });

  it('delivered events and their receipts are cleared after two weeks; waiting and parked events, and receipts from outside, never', async () => {
    const old = (a: string, set: string) => sql`UPDATE outbox_event SET created_at = now() - interval '40 days', ${sql.raw(set)} WHERE aggregate_id = ${a}`.execute(adminDb);
    for (const a of ['c-old', 'c-new', 'c-parked', 'c-waiting']) await publish(T, a);
    await old('c-old', `published_at = now() - interval '15 days'`); await old('c-new', `published_at = now() - interval '13 days'`); await old('c-parked', `dead_lettered_at = now() - interval '39 days'`); await old('c-waiting', 'attempts = 1');
    const id = async (a: string) => (await adminDb.selectFrom('outbox_event').select('id').where('aggregate_id', '=', a).executeTakeFirst())?.id;
    const receipts = [['event:x', await id('c-old')], ['event:x', await id('c-new')], ['payfast', await id('c-old')]] as Array<[string, string]>;
    for (const [consumer, event_id] of receipts) await sql`INSERT INTO inbox_receipt (tenant_id, consumer, event_id, received_at) VALUES (${T.tenantId}, ${consumer}, ${event_id}, now() - interval '20 days')`.execute(adminDb);
    const r = await app.get(PlatformJobs).cleanEvents(2); expect(r.events).toBeGreaterThanOrEqual(1); expect(r.receipts).toBe(1);
    expect(await Promise.all(['c-old', 'c-new', 'c-parked', 'c-waiting'].map(async (a) => Boolean(await id(a))))).toEqual([false, true, true, true]);
    const left = await sql<{ consumer: string; event_id: string }>`SELECT consumer, event_id FROM inbox_receipt WHERE tenant_id = ${T.tenantId} AND received_at < now() - interval '19 days' ORDER BY consumer`.execute(adminDb);
    expect(left.rows.map((x) => [x.consumer, x.event_id])).toEqual([receipts[1], receipts[2]]);
  });
});

describe('background jobs', () => {
  const job = (name: string, run: Job['run'], everyMs = 60_000): Job => ({ name, everyMs, run });
  const state = (name: string) => adminDb.selectFrom('platform_job').selectAll().where('name', '=', name).executeTakeFirstOrThrow();

  it('with two servers a job runs once per turn, and again when its turn comes', async () => {
    const [one, two] = [new JobRunner(adminDb), new JobRunner(adminDb)]; let runs = 0; const j = job('t-once', async () => { runs++; await pause(60); return { runs }; });
    const later = (seconds: number) => sql`UPDATE platform_job SET last_started_at = last_started_at - ${seconds} * interval '1 second' WHERE name = 't-once'`.execute(adminDb);      // time passes by hand, so a slow machine changes nothing
    expect((await Promise.all([one.runDue(j), two.runDue(j), one.runDue(j), two.runDue(j)])).sort()).toEqual(['done', 'not-due', 'not-due', 'not-due']);
    expect(runs).toBe(1); await later(30); expect(await two.runDue(j)).toBe('not-due'); await later(30); expect(await two.runDue(j)).toBe('done');
    expect(await state('t-once')).toMatchObject({ leased_by: null, failures: 0, last_result: { runs: 2 } });
  });

  it('a failure is written down and counted; the next success clears the count', async () => {
    const r = new JobRunner(adminDb); let bad = true; const j = job('t-fail', async () => { if (bad) throw new Error('no connection'); });
    for (let k = 1; k <= 3; k++) { expect(await r.runDue(j, true)).toBe('failed'); expect(await state('t-fail')).toMatchObject({ failures: k, last_error: 'no connection', leased_by: null }); }
    bad = false; expect(await r.runDue(j, true)).toBe('done'); expect((await state('t-fail')).failures).toBe(0);
  });

  it('a job left by a server that died is taken over once its lease has run out, and the dead one can no longer write its result', async () => {
    const dead = new JobRunner(adminDb), next = new JobRunner(adminDb); let finish = () => {}; const hang = new Promise<void>((r) => { finish = r; });
    const first = dead.runDue(job('t-dead', () => hang.then(() => ({ from: 'dead' })))); await vi.waitFor(async () => expect((await state('t-dead')).leased_by).not.toBeNull());
    const j = job('t-dead', async () => ({ from: 'next' })); expect(await next.runDue(j, true)).toBe('not-due');
    await sql`UPDATE platform_job SET leased_until = now() - interval '1 second' WHERE name = 't-dead'`.execute(adminDb);
    expect(await next.runDue(j, true)).toBe('done'); finish(); await first; expect((await state('t-dead')).last_result).toEqual({ from: 'next' });
  });

  it('starts by itself on a server that has the role, keeps its rhythm, and lets a running job finish before the server stops', async () => {
    const env = { NODE_ENV: process.env.NODE_ENV, VITEST: process.env.VITEST, ROLE: process.env.ROLE }; let runs = 0, finished = 0;
    const make = () => { const r = new JobRunner(adminDb); r.add(job('t-loop', async () => { runs++; await pause(120); finished++; }, 200)); return r; };
    try {
      delete process.env.VITEST; process.env.NODE_ENV = 'production';
      process.env.ROLE = 'api'; const web = make(); web.onApplicationBootstrap(); await pause(1_300); await web.beforeApplicationShutdown(); expect(runs).toBe(0);
      process.env.ROLE = 'worker'; const worker = make(); worker.onApplicationBootstrap(); expect(worker.alive()).toBe(true); expect(worker.alive(Date.now() + 20 * 60_000)).toBe(false);
      await vi.waitFor(() => expect(runs).toBe(2), { timeout: 5_000, interval: 5 }); await worker.beforeApplicationShutdown(); expect(finished).toBe(2); await pause(500); expect(runs).toBe(2);
      const patient = make(); let early = 0; patient.add({ name: 't-later', everyMs: 1_000, firstMs: 60_000, run: async () => { early++; } }); patient.onApplicationBootstrap(); await pause(1_600); await patient.beforeApplicationShutdown(); expect(early).toBe(0); expect(runs).toBeGreaterThan(2);
      expect(() => new JobRunner(null).onApplicationBootstrap()).toThrow(/DATABASE_URL_ADMIN/);
    } finally { for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });

  it('the platform’s own jobs are all there and none runs by itself in tests', () => {
    expect(app.get(JobRunner).list().map((j) => j.name)).toEqual(['event-relay', 'expire-holds', 'expire-web-holds', 'booking-emails', 'watch', 'online-payments', 'revenue-protect', 'night-run', 'auto-check-out', 'owner-digest', 'ar-reminders', 'guest-notices', 'housekeeping-evening', 'loyalty-nightly', 'inventory-check', 'event-cleanup', 'hotel-addresses']);
  });

  it('every one of them runs with the rights the platform connection has', async () => {
    const r = app.get(JobRunner); for (const j of r.list()) expect(await r.runDue(j, true), `${j.name}: ${(await state(j.name).catch(() => null))?.last_error ?? ''}`).toBe('done');
  });

  it('the hourly check finds counts that disagree with the bookings, in any business, and raises an alarm', async () => {
    const good = await hotel(app, T), bad = await hotel(app, B); await good.book(); await bad.book(); const jobs = app.get(PlatformJobs), ops = app.get(OperationsService);
    const before = await jobs.checkInventory();                                                                 // other test files leave hotels with counters damaged on purpose
    expect(await good.check()).toEqual({ issues: [], ledger: [] }); expect(await bad.check()).toEqual({ issues: [], ledger: [] });
    await adminDb.updateTable('inventory_day').set({ reserved: 0 }).where('property_id', '=', bad.pid).where('room_type_id', '=', bad.rt.STD!).where('business_date', '=', '2026-11-05').execute();
    const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      expect(await app.get(JobRunner).runDue(app.get(JobRunner).list().find((j) => j.name === 'inventory-check')!, true)).toBe('done');
      const alarms = ops.alarms(await ops.numbers()); expect(alarms).toEqual(expect.arrayContaining([expect.stringMatching(new RegExp(`^COUNTS_DIFFER ${before.differences + 1} `)), expect.stringMatching(new RegExp(`^COUNTS_BYPASSED ${before.bypassed + 1} `))]));
      log.mockClear(); await jobs.watch(); await jobs.watch();
      const said = log.mock.calls.map((c) => String(c[0])).filter((m) => m.startsWith('ALARM COUNTS_DIFFER')); expect(said).toHaveLength(1);        // said once, not every minute
    } finally { log.mockRestore(); await adminDb.updateTable('inventory_day').set({ reserved: 1 }).where('property_id', '=', bad.pid).where('room_type_id', '=', bad.rt.STD!).where('business_date', '=', '2026-11-05').execute(); }
  });
});

describe('an alarm reaches a person', () => {
  const run = async (name: string) => expect(await app.get(JobRunner).runDue(app.get(JobRunner).list().find((j) => j.name === name)!, true)).toBe('done');

  it('Setup check shows each hotel its own room counts, and the owner whether the background work runs', async () => {
    const good = await hotel(app, T), bad = await hotel(app, T); await good.book(); await bad.book();
    const items = async () => (await bad.ok(bad.call('GET', '/v1/readiness'))).items as Array<{ code: string; status: string; propertyId: string | null; count: number; detail: string }>;
    let r = await items(); const counts = (pid: string) => r.filter((x) => x.propertyId === pid && x.code.startsWith('ROOM_COUNTS')), work = () => r.filter((x) => x.code.startsWith('JOBS'));
    expect(counts(bad.pid)).toMatchObject([{ code: 'ROOM_COUNTS', status: 'OK' }]); expect(work()).toMatchObject([{ code: 'JOBS', status: 'OK' }]);
    const set = (reserved: number) => adminDb.updateTable('inventory_day').set({ reserved }).where('property_id', '=', bad.pid).where('room_type_id', '=', bad.rt.STD!).where('business_date', '=', '2026-11-05').execute();
    await set(0);
    try {
      for (const j of app.get(JobRunner).list()) await run(j.name);
      r = await items();
      expect(counts(bad.pid)).toMatchObject([{ code: 'ROOM_COUNTS_DIFFER', status: 'ACTION', count: 1, detail: '2026-11-05 STD' }]);                                                     // wrong in two ways, still one night
      expect(counts(good.pid)).toMatchObject([{ code: 'ROOM_COUNTS', status: 'OK' }]); expect(work()).toMatchObject([{ code: 'JOBS', status: 'OK' }]);
      await sql`UPDATE platform_job SET last_success_at = now() - interval '1 day' WHERE name = 'expire-holds'`.execute(adminDb);
      r = await items(); expect(work()).toMatchObject([{ code: 'JOBS_TROUBLE', status: 'ACTION', detail: 'JOB_SILENT expire-holds' }]);
      // after a long stop the others run first, and the check does not take its own old time for a fault
      await sql`UPDATE platform_job SET last_success_at = now() - interval '1 day' WHERE name = 'watch'`.execute(adminDb); await run('expire-holds'); const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      try { await run('watch'); expect(log.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('JOB_SILENT'))).toEqual([]); } finally { log.mockRestore(); }
    } finally { await set(1); }
  }, 60_000);

  it('a system whose background work never started says so, instead of saying all is well', async () => {
    const never = new JobRunner(adminDb); never.add({ name: 't-never', everyMs: 1_000, run: async () => {} }); const clock = { now: () => Date.now() };
    expect(await new OperationsService(adminDb, never, clock).troubles()).toEqual(['JOBS_OFF']); expect(await new OperationsService(null, never, clock).troubles()).toEqual(['JOBS_OFF']);
  });

  it('by email to ALARM_EMAIL: when it changes, not every minute and not again after a restart, and once more when it is over', async () => {
    const mail = app.get(MailService), was = mail.transport, sent: Array<{ to: string; subject: string; text: string }> = []; let broken = false;
    mail.transport = { send: async (m) => { if (broken) throw new Error('mail is down'); sent.push(m); return { id: null }; } }; process.env.MAIL_FROM = 'stay@hotel.test';
    const alarms = vi.spyOn(app.get(OperationsService), 'alarms'), quiet = [vi.spyOn(Logger.prototype, 'error'), vi.spyOn(Logger.prototype, 'warn')].map((s) => s.mockImplementation(() => undefined));
    const later = (minutes: number) => sql`UPDATE platform_job SET last_result = jsonb_set(last_result, '{mailed,at}', to_jsonb((last_result #>> '{mailed,at}')::bigint - ${minutes * 60_000}::bigint)) WHERE name = 'watch'`.execute(adminDb);
    try {
      alarms.mockReturnValue(['HOLDS_LATE 2 hold(s) have run out']); await run('watch'); expect(sent).toHaveLength(0);                       // nobody named: only the log
      process.env.ALARM_EMAIL = 'ops@hotel.test'; await run('watch'); expect(sent).toMatchObject([{ to: 'ops@hotel.test', subject: 'Stay360 needs attention: HOLDS_LATE' }]);
      alarms.mockReturnValue(['HOLDS_LATE 3 hold(s) have run out']); await run('watch'); await later(60); await run('watch'); expect(sent).toHaveLength(1);       // another number is not news
      alarms.mockReturnValue(['HOLDS_LATE 3 hold(s) have run out', 'JOB_FAILING owner-digest failed 3 times in a row: x']); await run('watch'); expect(sent[1]!.subject).toBe('Stay360 needs attention: HOLDS_LATE, JOB_FAILING owner-digest');
      alarms.mockReturnValue([]); await run('watch'); expect(sent).toHaveLength(2);                                                           // on and off again within 15 minutes: wait
      await later(16); broken = true; await run('watch'); broken = false; await run('watch'); expect(sent).toHaveLength(2);                   // mail down: the job goes on, and tries again later
      await later(16); await run('watch'); await later(16); await run('watch'); expect(sent).toHaveLength(3); expect(sent[2]!.subject).toBe('Stay360: all clear again');
      alarms.mockReturnValue(['EVENTS_PARKED 1 event(s)']); await run('watch'); expect(sent).toHaveLength(4); await later(25 * 60); await run('watch'); expect(sent).toHaveLength(5);     // still there a day later: once more
    } finally { mail.transport = was; delete process.env.MAIL_FROM; delete process.env.ALARM_EMAIL; for (const s of [alarms, ...quiet]) s.mockRestore(); }
  });
});

describe('roles and metrics', () => {
  it('no role means both; an unknown one stops the start instead of leaving the jobs unrun', () => {
    const env = { DATABASE_URL_APP: 'postgres://x' }; expect(loadConfig(env).role).toBe('all'); expect(loadConfig({ ...env, ROLE: 'api' }).role).toBe('api'); expect(loadConfig({ ...env, ROLE: 'worker' }).role).toBe('worker');
    expect(() => loadConfig({ ...env, ROLE: 'wroker' })).toThrow(/ROLE must be/);
  });
  it('the numbers are shown only to whoever has the token, and name no hotel or guest', async () => {
    const get = (h: Record<string, string> = {}) => app.inject({ method: 'GET', url: '/metrics', headers: h });
    expect((await get()).statusCode).toBe(404); process.env.METRICS_TOKEN = 'metrics-secret-1';
    expect((await get()).statusCode).toBe(401); expect((await get({ authorization: 'Bearer wrong' })).statusCode).toBe(401);
    const r = await get({ authorization: 'Bearer metrics-secret-1' }); expect(r.statusCode).toBe(200); expect(r.headers['content-type']).toContain('text/plain');
    expect(r.body).toMatch(/^stay360_events_pending \d+$/m); expect(r.body).toMatch(/^stay360_job_failures_in_a_row\{job="event-relay"\} 0$/m); expect(r.body).not.toMatch(/Hotel|Guest|jobs-a/);
  });
});
