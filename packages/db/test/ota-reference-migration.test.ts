import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../src/migrate.js';
import { ownerPool, seedTenant } from './helpers.js';

/** A migration that fails keeps production from starting, and real hotels do have bookings entered twice: 0112 is run here over such data. */
describe('migration 0112 over bookings that were entered twice', () => {
  it('does not fail, touches no booking, marks all but the first, and refuses new ones from then on', async () => {
    const A = await seedTenant('dup-a'), B = await seedTenant('dup-b');
    const c = await ownerPool.connect();
    const tenant = (id: string) => c.query(`SELECT set_config('app.tenant_id', $1, true)`, [id]);
    const insert = async (S: typeof A, no: string, o: { source?: string; ref: string | null; status?: string; at?: string }) => {
      await tenant(S.tenantId);
      const g = (await c.query(`INSERT INTO guest (tenant_id, full_name) VALUES ($1, 'Guest') RETURNING id`, [S.tenantId])).rows[0].id;
      await c.query(`INSERT INTO reservation (tenant_id, property_id, confirmation_no, guest_id, status, source, channel, residency, currency, external_ref, created_at) VALUES ($1,$2,$3,$4,$5,$6,'OTA','RESIDENT','PKR',$7,$8)`,
        [S.tenantId, S.propertyId, no, g, o.status ?? 'CONFIRMED', o.source ?? 'OTA_BOOKING_COM', o.ref, o.at ?? '2026-10-01']);
    };
    try {
      await c.query('BEGIN');
      await c.query('DROP INDEX reservation_ota_ref_uq'); await c.query('ALTER TABLE reservation DROP COLUMN ext_ref_duplicate');       // as the database was before 0112
      await insert(A, 'A1', { ref: '4100', at: '2026-10-01' }); await insert(A, 'A2', { ref: ' 4100 ', at: '2026-10-02' }); await insert(A, 'A3', { ref: '4100', at: '2026-10-03' });
      await insert(A, 'A4', { ref: '4100', at: '2026-09-01', status: 'CANCELLED' }); await insert(A, 'A5', { ref: '4100', source: 'OTA_AGODA' });
      await insert(A, 'A6', { ref: 'Q-1', source: 'CORPORATE' }); await insert(A, 'A7', { ref: 'Q-1', source: 'CORPORATE' });
      await insert(A, 'A8', { ref: '' }); await insert(A, 'A9', { ref: '  ' }); await insert(A, 'A10', { ref: null }); await insert(A, 'A11', { ref: null });
      await insert(B, 'B1', { ref: '4100' }); await insert(B, 'B2', { ref: '4100', at: '2026-10-05' });
      await tenant('');                                                                                                               // migrations run without a tenant
      await c.query(readFileSync(join(MIGRATIONS_DIR, '0112_ota_reference_unique.sql'), 'utf8'));
      const forced = await c.query(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'reservation'::regclass`);
      expect(forced.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
      expect((await c.query('SELECT count(*)::int AS n FROM reservation')).rows[0].n).toBe(0);                                        // row-level security holds the owner again
      const marked: string[] = []; for (const S of [A, B]) { await tenant(S.tenantId); marked.push(...(await c.query(`SELECT confirmation_no AS n FROM reservation WHERE ext_ref_duplicate ORDER BY 1`)).rows.map((r) => r.n)); }
      expect(marked).toEqual(['A2', 'A3', 'B2']);
      await expect(insert(A, 'A12', { ref: '4100' })).rejects.toThrow(/reservation_ota_ref_uq/);
    } finally { await c.query('ROLLBACK'); c.release(); }
  });
});
