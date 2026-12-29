import { Kysely, PostgresDialect, sql, type Transaction } from 'kysely';
import pg from 'pg';
import type { DB } from './types.js';

// Calendar dates must stay strings (YYYY-MM-DD): a JS Date would shift days with the server time zone.
pg.types.setTypeParser(1082, (v: string) => v);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface PoolLimits {
  /** How long a request may wait for a free connection before it fails (instead of waiting for ever). */
  acquireTimeoutMs?: number;
  /** The server ends a session left idle inside an open transaction this long, releasing its locks. */
  idleInTransactionMs?: number;
}

/**
 * A connection pool that cannot hang for ever: a request that cannot get a connection fails after `acquireTimeoutMs`,
 * and a transaction left open and idle (its holder stuck or gone) is ended by the server after `idleInTransactionMs`.
 */
export function createDb(connectionString: string, max = 10, { acquireTimeoutMs = 15_000, idleInTransactionMs = 60_000 }: PoolLimits = {}): Kysely<DB> {
  return new Kysely<DB>({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString, max, connectionTimeoutMillis: acquireTimeoutMs, idle_in_transaction_session_timeout: idleInTransactionMs }) }) });
}

/**
 * Runs `fn` in a transaction whose RLS context is `tenantId`. The setting is transaction-local (set_config(..., true)),
 * so it cannot leak to another request on a pooled connection. Every tenant-scoped query MUST go through this.
 */
export async function withTenant<T>(db: Kysely<DB>, tenantId: string, fn: (trx: Transaction<DB>) => Promise<T>): Promise<T> {
  if (!UUID.test(tenantId)) throw new Error('withTenant: tenantId must be a UUID');
  return db.transaction().execute(async (trx) => {
    await sql`SELECT set_config('app.tenant_id', ${tenantId}, true)`.execute(trx);
    return fn(trx);
  });
}

/** Pre-authentication lookup: resolves a tenant id from its slug via the narrowly scoped `tenant_slug_lookup` RLS policy. */
export async function resolveTenantBySlug(db: Kysely<DB>, slug: string): Promise<{ id: string; status: string } | undefined> {
  if (!/^[a-z0-9][a-z0-9-]{1,62}$/i.test(slug)) return undefined;
  return db.transaction().execute(async (trx) => {
    await sql`SELECT set_config('app.lookup_slug', ${slug}, true)`.execute(trx);
    return trx.selectFrom('tenant').select(['id', 'status']).where('slug', '=', slug).executeTakeFirst();
  });
}
