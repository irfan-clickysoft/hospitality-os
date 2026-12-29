import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../src/migrate.js';
import { adminPool, ownerPool, seedTenant, type Seeded } from './helpers.js';

/** 0189's data step, run as a deployment runs it (the schema's owner, whom row-level security shows nothing), against hotels that are there first. */
const file = readFileSync(join(MIGRATIONS_DIR, readdirSync(MIGRATIONS_DIR).find((f) => f.startsWith('0189_'))!), 'utf8');
const DATA = file.slice(file.indexOf('ALTER TABLE property NO FORCE'));
const q = async <T = Record<string, unknown>>(text: string, v: unknown[] = []) => (await adminPool.query(text, v)).rows as T[];
const guest = (t: Seeded, nationality: string | null) => q(`INSERT INTO guest (tenant_id, full_name, nationality, residency) VALUES ($1, 'Guest', $2, $3)`, [t.tenantId, nationality, !nationality || nationality === 'PK' ? 'RESIDENT' : 'NON_RESIDENT']);
const residency = async (t: Seeded) => Object.fromEntries((await q<{ n: string; residency: string }>(`SELECT coalesce(nationality, '-') AS n, residency FROM guest WHERE tenant_id = $1`, [t.tenantId])).map((r) => [r.n, r.residency]));
afterAll(async () => { await adminPool.end(); await ownerPool.end(); });

describe('0189: a hotel\'s home country', () => {
  it('makes Americans local at the US hotels only, and leaves a hotel in Pakistan as it was, one priced in dollars included', async () => {
    const [us, pk, pkUsd] = [await seedTenant(`home-us-${randomUUID().slice(0, 8)}`), await seedTenant(`home-pk-${randomUUID().slice(0, 8)}`), await seedTenant(`home-pd-${randomUUID().slice(0, 8)}`)];
    await q(`UPDATE property SET currency = 'USD', timezone = 'America/Chicago' WHERE tenant_id = $1`, [us.tenantId]); await q(`UPDATE property SET currency = 'USD', timezone = 'Asia/Karachi' WHERE tenant_id = $1`, [pkUsd.tenantId]);
    for (const t of [us, pk, pkUsd]) for (const n of ['US', 'PK', 'DE', null]) await guest(t, n);
    const c = await ownerPool.connect();
    try { await c.query('BEGIN'); await c.query(DATA); await c.query('COMMIT'); } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
    const country = async (t: Seeded) => (await q<{ country: string }>(`SELECT DISTINCT country FROM property WHERE tenant_id = $1`, [t.tenantId])).map((r) => r.country);
    expect([await country(us), await country(pk), await country(pkUsd)]).toEqual([['US'], ['PK'], ['PK']]);
    expect(await residency(us)).toEqual({ US: 'RESIDENT', PK: 'NON_RESIDENT', DE: 'NON_RESIDENT', '-': 'RESIDENT' });
    for (const t of [pk, pkUsd]) expect(await residency(t)).toEqual({ US: 'NON_RESIDENT', PK: 'RESIDENT', DE: 'NON_RESIDENT', '-': 'RESIDENT' });
    expect((await q<{ f: boolean }>(`SELECT bool_and(relforcerowsecurity) AS f FROM pg_class WHERE relname IN ('property', 'guest', 'reservation', 'stay_guest')`))[0]!.f).toBe(true);      // closed again
  });
});
