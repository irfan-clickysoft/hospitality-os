import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../src/migrate.js';
import { adminPool, ownerPool, seedTenant, type Seeded } from './helpers.js';

/** The hotels already running when 0118 arrives. The role sync only adds rights, so the migration itself must take these two away, in every business and from the front desk only. */
const SQL = readFileSync(join(MIGRATIONS_DIR, '0118_desk_without_reports.sql'), 'utf8');
const HAD = ['company.view', 'folio.view', 'report.view', 'reservation.view'];
let tenants: Seeded[];
beforeAll(async () => {
  tenants = [await seedTenant(`desk-a-${randomUUID().slice(0, 8)}`), await seedTenant(`desk-b-${randomUUID().slice(0, 8)}`)];
  for (const t of tenants) for (const k of ['front_desk_agent', 'accountant']) {
    const id = (await adminPool.query(`INSERT INTO role (tenant_id, key, name) VALUES ($1,$2,$2) RETURNING id`, [t.tenantId, k])).rows[0].id as string;
    for (const p of HAD) await adminPool.query(`INSERT INTO role_permission (tenant_id, role_id, permission_key) VALUES ($1,$2,$3)`, [t.tenantId, id, p]);
  }
});
afterAll(async () => { await adminPool.end(); await ownerPool.end(); });
const rights = async (t: Seeded, key: string) => (await adminPool.query(`SELECT rp.permission_key AS p FROM role_permission rp JOIN role r ON r.tenant_id = rp.tenant_id AND r.id = rp.role_id WHERE r.tenant_id = $1 AND r.key = $2 ORDER BY 1`, [t.tenantId, key])).rows.map((x) => x.p as string);

describe('0118: the front desk without reports and companies', () => {
  it('reaches the front desk of every business and nobody else; it can run again; the tables are protected again', async () => {
    for (let i = 0; i < 2; i++) {
      const c = await ownerPool.connect();
      try { await c.query('BEGIN'); await c.query(SQL); await c.query('COMMIT'); } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
    }
    for (const t of tenants) { expect(await rights(t, 'front_desk_agent')).toEqual(['folio.view', 'reservation.view']); expect(await rights(t, 'accountant')).toEqual(HAD); }
    const { rows } = await ownerPool.query(`SELECT relname, relforcerowsecurity AS forced FROM pg_class WHERE relname IN ('role','role_permission') ORDER BY relname`);
    expect(rows).toEqual([{ relname: 'role', forced: true }, { relname: 'role_permission', forced: true }]);
    expect((await adminPool.query(`SELECT count(*)::int AS n FROM permission WHERE key = 'report.center'`)).rows[0].n).toBe(1);
  });
});
