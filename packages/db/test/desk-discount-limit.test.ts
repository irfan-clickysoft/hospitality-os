import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../src/migrate.js';
import { adminPool, ownerPool, seedTenant, type Seeded } from './helpers.js';

/** The people already added when 0115 arrives. It runs as the schema's owner, whom row-level security would otherwise show no rows at all, so this checks that it really reaches them, in every tenant. */
const SQL = readFileSync(join(MIGRATIONS_DIR, '0115_desk_discount_limit.sql'), 'utf8');
let A: Seeded, B: Seeded;
const roles = new Map<string, string>();
beforeAll(async () => {
  A = await seedTenant(`limits-a-${randomUUID().slice(0, 8)}`); B = await seedTenant(`limits-b-${randomUUID().slice(0, 8)}`);
  for (const t of [A, B]) for (const k of ['front_desk_agent', 'cashier', 'night_auditor', 'reservation_agent', 'property_admin', 'housekeeper'])
    roles.set(`${t.tenantId}:${k}`, (await adminPool.query(`INSERT INTO role (tenant_id, key, name) VALUES ($1,$2,$2) RETURNING id`, [t.tenantId, k])).rows[0].id as string);
});
afterAll(async () => { await adminPool.end(); await ownerPool.end(); });

const person = async (t: Seeded, given: Array<[string, object?, string?]>) => {
  const u = (await adminPool.query(`INSERT INTO staff_user (tenant_id, email, full_name) VALUES ($1,$2,'Someone') RETURNING id`, [t.tenantId, `${randomUUID()}@limits.test`])).rows[0].id as string;
  for (const [key, limits, validTo] of given) await adminPool.query(`INSERT INTO role_assignment (tenant_id, user_id, role_id, scope_type, scope_id, limits, valid_from, valid_to) VALUES ($1,$2,$3,'PROPERTY',$4,$5,'2026-01-01',$6)`,
    [t.tenantId, u, roles.get(`${t.tenantId}:${key}`), t.propertyId, JSON.stringify(limits ?? {}), validTo ?? null]);
  return async () => Object.fromEntries((await adminPool.query(`SELECT r.key, ra.limits FROM role_assignment ra JOIN role r ON r.tenant_id = ra.tenant_id AND r.id = ra.role_id WHERE ra.user_id = $1`, [u])).rows.map((x) => [x.key, x.limits]));
};

describe('0115: a discount limit for the desk people already added', () => {
  it('reaches them in every tenant; managers, limits already set and ended roles stay as they are; the tables are protected again', async () => {
    const desk = await person(A, [['front_desk_agent'], ['cashier'], ['housekeeper']]);
    const elsewhere = await person(B, [['night_auditor']]);
    const manager = await person(A, [['property_admin']]);
    const agent = await person(A, [['reservation_agent']]);
    const both = await person(A, [['reservation_agent'], ['front_desk_agent']]);
    const own = await person(A, [['front_desk_agent', { maxDiscountPct: 25 }], ['cashier', { maxRefundMinor: 100 }]]);
    const misnamed = await person(A, [['front_desk_agent', { max_discount_pct: 5, max_refund_minor: 700 }]]);
    const left = await person(A, [['front_desk_agent', {}, '2026-02-01']]);
    const c = await ownerPool.connect();
    try { await c.query('BEGIN'); await c.query(SQL); await c.query('COMMIT'); } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }

    expect(await desk()).toEqual({ front_desk_agent: { maxDiscountPct: 10 }, cashier: { maxDiscountPct: 10 }, housekeeper: {} });
    expect(await elsewhere()).toEqual({ night_auditor: { maxDiscountPct: 10 } });
    expect(await manager()).toEqual({ property_admin: {} });
    expect(await agent()).toEqual({ reservation_agent: {} });
    expect(await both()).toEqual({ reservation_agent: { maxDiscountPct: 10 }, front_desk_agent: { maxDiscountPct: 10 } });
    expect(await own()).toEqual({ front_desk_agent: { maxDiscountPct: 25 }, cashier: { maxRefundMinor: 100, maxDiscountPct: 10 } });
    expect(await misnamed()).toEqual({ front_desk_agent: { maxDiscountPct: 5, maxRefundMinor: 700 } });
    expect(await left()).toEqual({ front_desk_agent: {} });
    const { rows } = await ownerPool.query(`SELECT relname, relforcerowsecurity AS forced FROM pg_class WHERE relname IN ('role','role_assignment') ORDER BY relname`);
    expect(rows).toEqual([{ relname: 'role', forced: true }, { relname: 'role_assignment', forced: true }]);
  });
});
