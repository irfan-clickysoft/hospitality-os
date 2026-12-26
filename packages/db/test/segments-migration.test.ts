import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../src/migrate.js';
import { ownerPool, seedTenant } from './helpers.js';

const STANDARD = ['LEISURE', 'CORPORATE', 'GOVERNMENT', 'GROUP', 'OTA', 'TRAVEL_AGENT', 'LONG_STAY', 'COMPLIMENTARY'];

/** Businesses that existed before 0127 got no market segments from it: migrations run as an owner that row-level security holds, so its seed saw no business. */
describe('market segments for businesses that existed before 0127', () => {
  it('0127 seed adds nothing as the migration owner; 0129 gives each business the standard list, keeps what it has, and can run twice', async () => {
    const A = await seedTenant('seg-mig-a'), B = await seedTenant('seg-mig-b');                       // made straight in the database: no segments, as before 0127
    const c = await ownerPool.connect();
    const tenant = (id: string) => c.query(`SELECT set_config('app.tenant_id', $1, true)`, [id]);
    const codes = async (id: string) => { await tenant(id); const r = (await c.query(`SELECT code, name, active FROM market_segment ORDER BY sort_order, code`)).rows; await tenant(''); return r; };
    try {
      await c.query('BEGIN');
      // B already has some of its own: the standard LEISURE renamed and switched off, a segment of its own, and one named like a standard segment
      await tenant(B.tenantId);
      await c.query(`INSERT INTO market_segment (tenant_id, code, name, active, sort_order) VALUES ($1,'LEISURE','Leisure travellers',false,10), ($1,'CONFERENCE','Conference',true,90), ($1,'CORP_DIRECT','Corporate',true,25)`, [B.tenantId]);
      await tenant('');                                                                                                               // migrations run without a tenant
      expect(await codes(A.tenantId)).toEqual([]);
      // what 0127 ran, run again the same way: it adds nothing
      const seed0127 = readFileSync(join(MIGRATIONS_DIR, '0127_market_segments_and_booking_alerts.sql'), 'utf8').match(/INSERT INTO market_segment[\s\S]*?ON CONFLICT DO NOTHING;/)![0];
      expect((await c.query(seed0127)).rowCount).toBe(0);
      expect(await codes(A.tenantId)).toEqual([]);

      const sql = readFileSync(join(MIGRATIONS_DIR, '0129_market_segments_existing_businesses.sql'), 'utf8');
      await c.query(sql);
      for (const t of ['tenant', 'market_segment']) {
        const forced = await c.query(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = $1::regclass`, [t]);
        expect(forced.rows[0], t).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
      }
      expect((await c.query('SELECT count(*)::int AS n FROM market_segment')).rows[0].n).toBe(0);                                   // row-level security holds the owner again
      const a = await codes(A.tenantId);
      expect(a.map((s) => s.code)).toEqual(STANDARD);
      expect(a.every((s) => s.active)).toBe(true);
      expect(a[0]).toMatchObject({ code: 'LEISURE', name: 'Individual / leisure' });
      // B keeps its own: LEISURE as renamed and off; the standard CORPORATE is not added beside its own "Corporate"; the rest are added
      const b = await codes(B.tenantId);
      expect(b.find((s) => s.code === 'LEISURE')).toMatchObject({ name: 'Leisure travellers', active: false });
      expect(b.map((s) => s.code).sort()).toEqual(['COMPLIMENTARY', 'CONFERENCE', 'CORP_DIRECT', 'GOVERNMENT', 'GROUP', 'LEISURE', 'LONG_STAY', 'OTA', 'TRAVEL_AGENT']);
      // a second run changes nothing and does not fail
      await c.query(sql);
      expect((await codes(A.tenantId)).length).toBe(8); expect((await codes(B.tenantId)).length).toBe(9);
    } finally { await c.query('ROLLBACK'); c.release(); }
  });
});
