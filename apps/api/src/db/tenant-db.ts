import { AsyncLocalStorage } from 'node:async_hooks';
import { sql, type Kysely, type Transaction } from 'kysely';
import { withTenant, type DB } from '@hos/db';
import { currentTenant } from '../tenancy/tenant-context.js';

interface OpenTx { tenantId: string; trx: Transaction<DB>; open: boolean; joined: Set<Promise<unknown>>; dbError?: unknown }
const openTx = new AsyncLocalStorage<OpenTx>();
/** A PostgreSQL error (SQLSTATE): after one, the server refuses the rest of the transaction and turns its COMMIT into a rollback. */
const isDbError = (e: unknown) => typeof (e as { code?: unknown })?.code === 'string' && (e as { code: string }).code.length === 5;

/** The only sanctioned way for services to touch tenant data: a transaction pinned to the request's tenant (RLS applies). */
export class TenantDb {
  constructor(private readonly db: Kysely<DB>) {}

  /**
   * Runs `fn` in a transaction for the request's tenant.
   *
   * Called while that tenant's transaction is already open in the same request (a service calling another service, or a
   * permission check made inside a transaction), it joins the open transaction instead of taking a second connection
   * from the pool. Holding one connection while waiting for another is how ten requests at once used to take every
   * connection and wait on each other for ever. The joined work commits or rolls back with the transaction it joined,
   * and reads what that transaction has already written.
   */
  tx<T>(fn: (trx: Transaction<DB>) => Promise<T>): Promise<T> {
    const tenantId = currentTenant().tenantId;
    const cur = openTx.getStore();
    if (cur?.open && cur.tenantId === tenantId) {
      const p = fn(cur.trx);
      cur.joined.add(p);
      p.then(() => { cur.joined.delete(p); }, (e) => { cur.joined.delete(p); if (isDbError(e)) cur.dbError ??= e; });
      return p;
    }
    return withTenant(this.db, tenantId, async (trx) => {
      const scope: OpenTx = { tenantId, trx, open: true, joined: new Set() };
      // work that joined this transaction but was not awaited by it finishes before the commit or rollback, never afterwards on a released connection
      const settle = async () => { while (scope.joined.size) await Promise.allSettled([...scope.joined]); scope.open = false; };
      let out: T;
      try {
        out = await openTx.run(scope, () => fn(trx));
      } catch (e) {
        await settle();
        throw e;
      }
      await settle();
      // a database error inside joined work that its caller caught: unless the caller undid it (a savepoint), the server now refuses the
      // rest of the transaction and would turn the COMMIT into a silent rollback. Ask the transaction; fail loudly if it is spoilt.
      if (scope.dbError) await sql`SELECT 1`.execute(trx).catch(() => { throw scope.dbError; });
      return out;
    });
  }
}
