import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../src/migrate.js';
import { ownerPool, seedTenant } from './helpers.js';

/** Card money taken before Card settlements (0126) was cleared by hand; 0138 makes the accounts that existed then start on the day 0126 ran. */
describe('migration 0138: where card settlements start', () => {
  it('a card, gateway or wallet account made before 0126 starts on the day it ran; a bank account, and an account made since, get no start', async () => {
    const S = await seedTenant('settle-from');
    const c = await ownerPool.connect();
    try {
      await c.query('BEGIN');
      const ran = (await c.query(`SELECT applied_at, applied_at::date::text AS d FROM schema_migrations WHERE filename = '0126_card_settlements.sql'`)).rows[0];
      await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [S.tenantId]);
      const add = async (kind: string, name: string, made: Date) =>
        (await c.query(`INSERT INTO payment_account (tenant_id, kind, name, bank_name, created_at) VALUES ($1,$2,$3,'HBL',$4) RETURNING id`, [S.tenantId, kind, name, made])).rows[0].id as string;
      const before = new Date(ran.applied_at.getTime() - 86_400_000), since = new Date(ran.applied_at.getTime() + 1000);
      const ids = { card: await add('CARD_CLEARING', 'Old card machine', before), gw: await add('GATEWAY', 'Old gateway', before), wallet: await add('WALLET', 'Old wallet', before),
        bank: await add('BANK', 'Old bank', before), fresh: await add('CARD_CLEARING', 'New card machine', since) };
      await c.query('ALTER TABLE payment_account DROP COLUMN settle_from');                                                          // as the database was before 0137
      await c.query(`SELECT set_config('app.tenant_id', '', true)`);                                                                // migrations run without a tenant
      await c.query(readFileSync(join(MIGRATIONS_DIR, '0138_card_settle_from.sql'), 'utf8'));
      const forced = await c.query(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'payment_account'::regclass`);
      expect(forced.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
      expect((await c.query('SELECT count(*)::int AS n FROM payment_account')).rows[0].n).toBe(0);                                  // row-level security holds the owner again
      await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [S.tenantId]);
      const got = Object.fromEntries((await c.query(`SELECT id, settle_from::text AS d FROM payment_account`)).rows.map((r) => [r.id, r.d]));
      expect([got[ids.card], got[ids.gw], got[ids.wallet], got[ids.bank], got[ids.fresh]]).toEqual([ran.d, ran.d, ran.d, null, null]);
    } finally { await c.query('ROLLBACK'); c.release(); }
  });
});
