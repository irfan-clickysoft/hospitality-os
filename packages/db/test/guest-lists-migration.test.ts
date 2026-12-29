import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../src/migrate.js';
import { ownerPool, seedTenant } from './helpers.js';

/** Businesses that existed before 0130 got no preference list and no VIP levels from it, and their VIP guests no level: migrations run as an owner that row-level security holds.
 *  0146 (`main`'s #261) adds them, with the row-level security lifted for its statements; its column changes are already on this database, so only that part is run here. */
describe('guest lists for businesses that existed before 0130', () => {
  it('0130 adds nothing as the migration owner; 0146 gives each business the standard lists and VIP guests the VIP level, keeps what it has, and can run twice', async () => {
    const A = await seedTenant('guest-lists-a'), B = await seedTenant('guest-lists-b');               // made straight in the database: no lists, as before 0130
    const c = await ownerPool.connect();
    const tenant = (id: string) => c.query(`SELECT set_config('app.tenant_id', $1, true)`, [id]);
    const read = async <T>(id: string, q: string, args: unknown[] = []) => { await tenant(id); const r = (await c.query(q, args)).rows as T[]; await tenant(''); return r; };
    const prefs = (id: string) => read<{ code: string; name: string }>(id, 'SELECT code, name FROM preference_option ORDER BY sort_order, code');
    const levels = (id: string) => read<{ code: string; name: string; active: boolean }>(id, 'SELECT code, name, active FROM vip_level ORDER BY rank, code');
    const levelOf = async (tid: string, guestId: string) => (await read<{ code: string | null }>(tid, 'SELECT l.code FROM guest g LEFT JOIN vip_level l ON l.id = g.vip_level_id AND l.tenant_id = g.tenant_id WHERE g.id = $1', [guestId]))[0]!.code;
    const guest = async (tid: string, name: string, vip: boolean) => { await tenant(tid); const id = (await c.query(`INSERT INTO guest (tenant_id, full_name, vip) VALUES ($1,$2,$3) RETURNING id`, [tid, name, vip])).rows[0].id as string; await tenant(''); return id; };
    try {
      await c.query('BEGIN');
      const aVip = await guest(A.tenantId, 'Old VIP guest', true), aPlain = await guest(A.tenantId, 'Old guest', false);
      // B already has some of its own: the standard soft pillow renamed, a level of its own, VIP renamed and switched off, and a VIP guest at its own level
      await tenant(B.tenantId);
      await c.query(`INSERT INTO preference_option (tenant_id, category, code, name, sort_order) VALUES ($1,'PILLOW','SOFT_PILLOW','Feather pillow',10), ($1,'OTHER','LATE_PAPER','Newspaper at 7',200)`, [B.tenantId]);
      const gold = (await c.query(`INSERT INTO vip_level (tenant_id, code, name, rank) VALUES ($1,'GOLD','Gold member',5) RETURNING id`, [B.tenantId])).rows[0].id as string;
      await c.query(`INSERT INTO vip_level (tenant_id, code, name, rank, active) VALUES ($1,'VIP','Very important',2,false)`, [B.tenantId]);
      await tenant('');
      const bGold = await guest(B.tenantId, 'Gold guest', true), bVip = await guest(B.tenantId, 'Marked VIP', true);
      await tenant(B.tenantId); await c.query('UPDATE guest SET vip_level_id = $1 WHERE id = $2', [gold, bGold]); await tenant('');   // migrations run without a tenant

      // what 0130 ran, run again the same way: it adds and changes nothing
      const m0130 = readFileSync(join(MIGRATIONS_DIR, '0130_guest_profile.sql'), 'utf8');
      for (const stmt of [/INSERT INTO preference_option[\s\S]*?\) AS v\([^)]*\);/, /INSERT INTO vip_level[\s\S]*?\) AS v\([^)]*\);/, /UPDATE guest g SET vip_level_id[^;]*;/]) {
        expect((await c.query(m0130.match(stmt)![0])).rowCount).toBe(0);
      }
      expect(await prefs(A.tenantId)).toEqual([]); expect(await levels(A.tenantId)).toEqual([]); expect(await levelOf(A.tenantId, aVip)).toBeNull();

      const m0146 = readFileSync(join(MIGRATIONS_DIR, '0146_guest_company_and_history.sql'), 'utf8');
      const sql = m0146.slice(m0146.indexOf('ALTER TABLE tenant NO FORCE ROW LEVEL SECURITY;'));
      expect(sql).toMatch(/^ALTER TABLE tenant NO FORCE[\s\S]*ALTER TABLE reservation_alert FORCE ROW LEVEL SECURITY;\s*$/);
      await c.query(sql);
      for (const t of ['tenant', 'preference_option', 'vip_level', 'guest', 'reservation', 'trace', 'reservation_alert']) {
        const forced = await c.query(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = $1::regclass`, [t]);
        expect(forced.rows[0], t).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
      }
      expect((await c.query('SELECT count(*)::int AS n FROM vip_level')).rows[0].n).toBe(0);                                         // row-level security holds the owner again

      // A: the lists new businesses get, and the VIP guest at the VIP level
      const a = await prefs(A.tenantId);
      expect(a.length).toBe(20); expect(a[0]).toEqual({ code: 'SOFT_PILLOW', name: 'Soft pillow' }); expect(a.map((p) => p.code)).toEqual(expect.arrayContaining(['NUT_ALLERGY', 'WELCOME_TEA', 'PARKING_INSIDE']));
      expect((await levels(A.tenantId)).map((l) => l.code)).toEqual(['REGULAR', 'VIP', 'VVIP']);
      expect(await levelOf(A.tenantId, aVip)).toBe('VIP'); expect(await levelOf(A.tenantId, aPlain)).toBeNull();

      // B keeps its own: the renamed pillow, its own items, VIP as renamed and off, and the Gold guest at Gold; a guest marked VIP gets no level that is switched off
      const b = await prefs(B.tenantId);
      expect(b.length).toBe(21); expect(b.find((p) => p.code === 'SOFT_PILLOW')!.name).toBe('Feather pillow');
      expect(await levels(B.tenantId)).toEqual([
        { code: 'REGULAR', name: 'Regular guest', active: true }, { code: 'VIP', name: 'Very important', active: false }, { code: 'VVIP', name: 'VVIP', active: true }, { code: 'GOLD', name: 'Gold member', active: true }]);
      expect(await levelOf(B.tenantId, bGold)).toBe('GOLD'); expect(await levelOf(B.tenantId, bVip)).toBeNull();

      // a second run changes nothing and does not fail
      await c.query(sql);
      expect((await prefs(A.tenantId)).length).toBe(20); expect((await levels(A.tenantId)).length).toBe(3); expect((await prefs(B.tenantId)).length).toBe(21);
      expect(await levelOf(A.tenantId, aVip)).toBe('VIP');
    } finally { await c.query('ROLLBACK'); c.release(); }
  });
});
