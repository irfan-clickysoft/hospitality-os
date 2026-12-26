import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { sql } from 'kysely';
import { TenantDb } from '../src/db/tenant-db.js';
import { runWithTenant } from '../src/tenancy/tenant-context.js';
import { as, createTestApp, provision } from './harness.js';

// The API's pool holds 10 connections. A request that held one connection while asking the pool for another (a service calling
// another service, or a permission check inside a transaction) let ten such requests at once take every connection and wait on
// each other for ever: the whole API stopped answering until it was restarted.
let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>, OM: Record<string, string>;
let pid = '';
const within = <X>(p: Promise<X>, ms: number) => Promise.race([p, new Promise<never>((_, no) => setTimeout(() => no(new Error(`still waiting after ${ms} ms: the pool is stuck`)), ms))]);

beforeAll(async () => {
  app = await createTestApp(); T = await provision(app, 'pool');
  O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true });
  const p = await app.inject({ method: 'POST', url: '/v1/properties', headers: O, payload: { legalEntityId: T.legalEntityId, code: 'POOL', name: 'Pool' } });
  pid = p.json().id;
  await app.inject({ method: 'POST', url: `/v1/properties/${pid}/go-live`, headers: O, payload: { openingBusinessDate: '2026-11-01' } });
});
afterAll(async () => { await app.close(); });

describe('more requests at once than the pool has connections', () => {
  it('the Inbox, the owner dashboard, the setup check and the asset summary all answer, and the pool is free afterwards', async () => {
    const urls = [`/v1/properties/${pid}/inbox`, '/v1/management/overview', '/v1/readiness', '/v1/finance/assets/summary'];
    const all = Array.from({ length: 40 }, (_, i) => app.inject({ method: 'GET', url: urls[i % urls.length]!, headers: OM }));
    const res = await within(Promise.all(all), 30_000);
    for (const r of res) expect(r.statusCode, r.body).toBe(200);
    const again = await within(app.inject({ method: 'GET', url: `/v1/properties/${pid}/inbox`, headers: OM }), 10_000);
    expect(again.statusCode).toBe(200);
  }, 60_000);
});

describe('a transaction asked for inside another one joins it', () => {
  const inTenant = <X>(fn: () => Promise<X>) => runWithTenant({ tenantId: T.tenantId }, fn);
  const pidOf = (trx: Parameters<Parameters<TenantDb['tx']>[0]>[0]) => sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(trx).then((r) => r.rows[0]!.pid);

  it('uses the same connection, sees what the outer one wrote, and is undone with it', async () => {
    const tdb = app.get(TenantDb);
    const name = `Joined ${Date.now()}`;
    let outer = 0, inner = 0, seen = false;
    await expect(inTenant(() => tdb.tx(async (trx) => {
      outer = await pidOf(trx);
      await trx.updateTable('property').set({ name }).where('id', '=', pid).execute();
      await tdb.tx(async (t2) => { inner = await pidOf(t2); seen = (await t2.selectFrom('property').select('name').where('id', '=', pid).executeTakeFirstOrThrow()).name === name; });
      throw new Error('undo');
    }))).rejects.toThrow('undo');
    expect(inner).toBe(outer);
    expect(seen).toBe(true);
    const after = await inTenant(() => tdb.tx((trx) => trx.selectFrom('property').select('name').where('id', '=', pid).executeTakeFirstOrThrow()));
    expect(after.name).not.toBe(name);
  });

  it('two checks run side by side inside a transaction share it too', async () => {
    const tdb = app.get(TenantDb);
    const pids = await inTenant(() => tdb.tx(async (trx) => Promise.all([pidOf(trx), tdb.tx(pidOf), tdb.tx(pidOf)])));
    expect(new Set(pids).size).toBe(1);
  });

  it('a database error that the caller swallowed does not turn into a silent rollback', async () => {
    const tdb = app.get(TenantDb);
    const name = `Kept ${Date.now()}`;
    await expect(inTenant(() => tdb.tx(async (trx) => {
      await trx.updateTable('property').set({ name }).where('id', '=', pid).execute();
      await tdb.tx((t2) => sql`SELECT 1 / 0`.execute(t2)).catch(() => undefined);
      return 'reported as saved';
    }))).rejects.toMatchObject({ code: '22012' });
  });

  it('a transaction started after the outer one finished gets its own', async () => {
    const tdb = app.get(TenantDb);
    let later: Promise<number> | null = null;
    const first = await inTenant(() => tdb.tx(async (trx) => { setTimeout(() => { later = inTenant(() => tdb.tx(pidOf)); }, 0); return pidOf(trx); }));
    await new Promise((r) => setTimeout(r, 20));
    expect(typeof first).toBe('number');
    expect(typeof (await later!)).toBe('number');
  });
});
