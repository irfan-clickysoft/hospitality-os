import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../src/migrate.js';
import { adminPool, ownerPool, seedTenant, type Seeded } from './helpers.js';

/** The hotels already running when 0204 arrives, with roles they made themselves: the role sync does not touch those. */
const SQL = readFileSync(join(MIGRATIONS_DIR, '0204_company_choose.sql'), 'utf8');
let tenants: Seeded[];
beforeAll(async () => {
  tenants = [await seedTenant(`cc-a-${randomUUID().slice(0, 8)}`), await seedTenant(`cc-b-${randomUUID().slice(0, 8)}`)];
  for (const t of tenants) for (const [k, had] of [['own_manager', ['company.view', 'user.manage']], ['own_desk', ['guest.view']]] as const) {
    const id = (await adminPool.query(`INSERT INTO role (tenant_id, key, name) VALUES ($1,$2,$2) RETURNING id`, [t.tenantId, k])).rows[0].id as string;
    for (const p of had) await adminPool.query(`INSERT INTO role_permission (tenant_id, role_id, permission_key) VALUES ($1,$2,$3)`, [t.tenantId, id, p]);
  }
});
afterAll(async () => { await adminPool.end(); await ownerPool.end(); });
const rights = async (t: Seeded, key: string) => (await adminPool.query(`SELECT rp.permission_key AS p FROM role_permission rp JOIN role r ON r.tenant_id = rp.tenant_id AND r.id = rp.role_id WHERE r.tenant_id = $1 AND r.key = $2 ORDER BY 1`, [t.tenantId, key])).rows.map((r) => r.p as string);

describe('0204: picking a company by name', () => {
  it('is given to every role that sees companies, in every business, and to no other; it can run again; the table is protected again', async () => {
    for (let i = 0; i < 2; i++) {
      const c = await ownerPool.connect();
      try { await c.query('BEGIN'); await c.query(SQL); await c.query('COMMIT'); } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
    }
    for (const t of tenants) { expect(await rights(t, 'own_manager')).toEqual(['company.choose', 'company.view', 'user.manage']); expect(await rights(t, 'own_desk')).toEqual(['guest.view']); }
    expect((await ownerPool.query(`SELECT relforcerowsecurity AS forced FROM pg_class WHERE relname = 'role_permission'`)).rows).toEqual([{ forced: true }]);
  });
});
