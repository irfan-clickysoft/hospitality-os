import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../src/migrate.js';
import { adminPool, ownerPool, seedTenant, type Seeded } from './helpers.js';

/** The hotels already running when 0119 arrives: their cooks and chefs lose the list of repairs, and nobody else does. */
const SQL = readFileSync(join(MIGRATIONS_DIR, '0119_kitchen_own_work.sql'), 'utf8');
const HAD = ['fnb.order', 'maintenance.request', 'maintenance.view'];
let tenants: Seeded[];
beforeAll(async () => {
  tenants = [await seedTenant(`kitchen-a-${randomUUID().slice(0, 8)}`), await seedTenant(`kitchen-b-${randomUUID().slice(0, 8)}`)];
  for (const t of tenants) for (const k of ['kitchen_cook', 'head_chef', 'maintenance_technician']) {
    const id = (await adminPool.query(`INSERT INTO role (tenant_id, key, name) VALUES ($1,$2,$2) RETURNING id`, [t.tenantId, k])).rows[0].id as string;
    for (const p of HAD) await adminPool.query(`INSERT INTO role_permission (tenant_id, role_id, permission_key) VALUES ($1,$2,$3)`, [t.tenantId, id, p]);
  }
});
afterAll(async () => { await adminPool.end(); await ownerPool.end(); });
const rights = async (t: Seeded, key: string) => (await adminPool.query(`SELECT rp.permission_key AS p FROM role_permission rp JOIN role r ON r.tenant_id = rp.tenant_id AND r.id = rp.role_id WHERE r.tenant_id = $1 AND r.key = $2 ORDER BY 1`, [t.tenantId, key])).rows.map((x) => x.p as string);

describe('0119: the kitchen has its own work', () => {
  it('reaches the kitchen of every business and nobody else; it can run again; the tables are protected again; a line needs no menu item', async () => {
    for (let i = 0; i < 2; i++) {
      const c = await ownerPool.connect();
      try { await c.query('BEGIN'); await c.query(SQL); await c.query('COMMIT'); } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
    }
    for (const t of tenants) { for (const k of ['kitchen_cook', 'head_chef']) expect(await rights(t, k)).toEqual(['fnb.order', 'maintenance.request']); expect(await rights(t, 'maintenance_technician')).toEqual(HAD); }
    const { rows } = await ownerPool.query(`SELECT relname, relforcerowsecurity AS forced FROM pg_class WHERE relname IN ('role','role_permission') ORDER BY relname`);
    expect(rows).toEqual([{ relname: 'role', forced: true }, { relname: 'role_permission', forced: true }]);
    expect((await ownerPool.query(`SELECT is_nullable FROM information_schema.columns WHERE table_name = 'fnb_order_line' AND column_name = 'menu_item_id'`)).rows[0].is_nullable).toBe('YES');
  });
});
