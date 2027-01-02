import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../src/migrate.js';
import { adminPool, ownerPool, seedTenant, type Seeded } from './helpers.js';

/** 0203's data step, run as a deployment runs it (the schema's owner, whom row-level security shows nothing), against guests that are there first. */
const file = readFileSync(join(MIGRATIONS_DIR, readdirSync(MIGRATIONS_DIR).find((f) => f.startsWith('0203_'))!), 'utf8');
const DATA = file.slice(file.indexOf('ALTER TABLE property NO FORCE'));
const q = async <T = Record<string, unknown>>(text: string, v: unknown[] = []) => (await adminPool.query(text, v)).rows as T[];
const add = (t: Seeded, phone: string | null, norm: string | null) => q(`INSERT INTO guest (tenant_id, full_name, phone, phone_norm) VALUES ($1, 'Guest', $2, $3)`, [t.tenantId, phone, norm]);
const norms = async (t: Seeded) => Object.fromEntries((await q<{ p: string; n: string | null }>(`SELECT coalesce(phone, '-') AS p, phone_norm AS n FROM guest WHERE tenant_id = $1`, [t.tenantId])).map((r) => [r.p, r.n]));
afterAll(async () => { await adminPool.end(); await ownerPool.end(); });

describe('0203: phone numbers read by the hotel\'s country', () => {
  it('puts right the numbers saved at a US hotel, and leaves those of a hotel in Pakistan', async () => {
    const [us, pk] = [await seedTenant(`ph-us-${randomUUID().slice(0, 8)}`), await seedTenant(`ph-pk-${randomUUID().slice(0, 8)}`)];
    await q(`UPDATE property SET country = 'US' WHERE tenant_id = $1`, [us.tenantId]);
    const saved: Array<[string | null, string | null]> = [['(312) 555-0142', '3125550142'], ['+1 312 555 0143', '13125550143'], ['0300-1234567', '923001234567'], ['011 44 7700 900123', '011447700900123'], ['+65 9123 4567', '6591234567'], ['12', null], [null, null]];
    for (const t of [us, pk]) for (const [p, n] of saved) await add(t, p, n);
    const c = await ownerPool.connect();
    try { await c.query('BEGIN'); await c.query(DATA); await c.query('COMMIT'); } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
    // the same answers as normalizePhone gives (apps/api/test/phone.test.ts)
    expect(await norms(us)).toEqual({ '(312) 555-0142': '13125550142', '+1 312 555 0143': '13125550143', '0300-1234567': '03001234567', '011 44 7700 900123': '447700900123', '+65 9123 4567': '6591234567', '12': null, '-': null });
    expect(await norms(pk)).toEqual(Object.fromEntries(saved.map(([p, n]) => [p ?? '-', n])));
    expect((await q<{ f: boolean }>(`SELECT bool_and(relforcerowsecurity) AS f FROM pg_class WHERE relname IN ('property', 'guest')`))[0]!.f).toBe(true);      // closed again
  });
});
