import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../src/migrate.js';
import { adminPool, ownerPool, seedTenant, type Seeded } from './helpers.js';

/**
 * 0178 and 0179: the data steps that 0127, 0130, 0152, 0161 and 0177 meant for the businesses already there. Migrations run as the schema's owner,
 * whom forced row-level security shows no tenants and no rows, so on a database that already had a business those steps did nothing. These run them
 * as the owner, as a deployment does, against businesses that are there first.
 */
const read = (prefix: string) => readFileSync(join(MIGRATIONS_DIR, readdirSync(MIGRATIONS_DIR).find((f) => f.startsWith(prefix))!), 'utf8');
const SQL = [read('0178_'), read('0179_')];
const asOwner = async () => {
  const c = await ownerPool.connect();
  try { for (const s of SQL) { await c.query('BEGIN'); await c.query(s); await c.query('COMMIT'); } } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
};
const q = async <T = Record<string, unknown>>(text: string, v: unknown[] = []) => (await adminPool.query(text, v)).rows as T[];
const LONG_AGO = '2020-01-01T00:00:00Z';
let A: Seeded, B: Seeded;
const ids: Record<string, string> = {};

beforeAll(async () => {
  A = await seedTenant(`backfill-a-${randomUUID().slice(0, 8)}`); B = await seedTenant(`backfill-b-${randomUUID().slice(0, 8)}`);
  // A: a business from before all of it: a group, VIP guests, a package with a free part, rooms whose words say the beds
  ids.groupA = (await q<{ id: string }>(`INSERT INTO reservation_group (tenant_id, property_id, seq, name, contact_name, cutoff_date) VALUES ($1,$2,1,'Old tour','Somebody','2026-11-01') RETURNING id`, [A.tenantId, A.propertyId]))[0]!.id;
  ids.vipOld = (await q<{ id: string }>(`INSERT INTO guest (tenant_id, full_name, vip, created_at) VALUES ($1,'Old VIP',true,$2) RETURNING id`, [A.tenantId, LONG_AGO]))[0]!.id;
  ids.vipNew = (await q<{ id: string }>(`INSERT INTO guest (tenant_id, full_name, vip) VALUES ($1,'Newer VIP',true) RETURNING id`, [A.tenantId]))[0]!.id;   // made since: whoever made it chose
  ids.plain = (await q<{ id: string }>(`INSERT INTO guest (tenant_id, full_name, created_at) VALUES ($1,'Not VIP',$2) RETURNING id`, [A.tenantId, LONG_AGO]))[0]!.id;
  const pkg = async (code: string, createdAt: string | null) => (await q<{ id: string }>(`INSERT INTO package (tenant_id, property_id, code, name, created_by${createdAt ? ', created_at' : ''}) VALUES ($1,$2,$3,$3,$4${createdAt ? ',$5' : ''}) RETURNING id`,
    [A.tenantId, A.propertyId, code, A.userId, ...(createdAt ? [createdAt] : [])]))[0]!.id;
  const part = async (p: string, name: string, price: number, usedOn = 'SAME_DAY') => (await q<{ id: string }>(`INSERT INTO package_part (tenant_id, package_id, name, txn_code, price_minor, used_on) VALUES ($1,$2,$3,'MISC',$4,$5) RETURNING id`,
    [A.tenantId, p, name, price, usedOn]))[0]!.id;
  const old = await pkg('OLD', LONG_AGO), fresh = await pkg('NEW', null);
  ids.wifi = await part(old, 'Free Wi-Fi', 0); ids.breakfast = await part(old, 'Breakfast', 150000); ids.oldChosen = await part(old, 'Free parking', 0, 'NEXT_DAY');
  ids.freshWifi = await part(fresh, 'Free Wi-Fi', 0);
  const type = async (code: string, beds: string | null, createdAt: string | null, bedType: string | null = null) => (await q<{ id: string }>(
    `INSERT INTO room_type (tenant_id, property_id, code, name, max_adults, max_occupancy, bed_config, bed_type${createdAt ? ', created_at' : ''}) VALUES ($1,$2,$3,$3,2,3,$4,$5${createdAt ? ',$6' : ''}) RETURNING id`,
    [A.tenantId, A.propertyId, code, beds, bedType, ...(createdAt ? [createdAt] : [])]))[0]!.id;
  ids.twin = await type('TWN', 'Two single beds', LONG_AGO); ids.king = await type('KNG', '1 King bed', LONG_AGO); ids.vague = await type('FAM', 'Family beds', LONG_AGO);
  ids.set = await type('SET', 'Queen bed', LONG_AGO, 'DOUBLE'); ids.newType = await type('NEW', 'Twin beds', null);
  ids.room = (await q<{ id: string }>(`INSERT INTO room (tenant_id, property_id, room_type_id, number, bed_config, created_at) VALUES ($1,$2,$3,'101','Double bed',$4) RETURNING id`, [A.tenantId, A.propertyId, ids.vague, LONG_AGO]))[0]!.id;
  // B: a business that already has its own lists keeps them as they are
  await q(`INSERT INTO group_block_status (tenant_id, code, name, holds_rooms, is_default) VALUES ($1,'BOOKED','Booked',true,true)`, [B.tenantId]);
  await q(`INSERT INTO market_segment (tenant_id, code, name) VALUES ($1,'WALK_IN','Walk-in')`, [B.tenantId]);
  await q(`INSERT INTO vip_level (tenant_id, code, name, rank) VALUES ($1,'GOLD','Gold',1)`, [B.tenantId]);
  await q(`INSERT INTO preference_option (tenant_id, category, code, name, sort_order) VALUES ($1,'ROOM','SEA_VIEW','Sea view',1)`, [B.tenantId]);
  ids.groupB = (await q<{ id: string }>(`INSERT INTO reservation_group (tenant_id, property_id, seq, name, contact_name, cutoff_date) VALUES ($1,$2,1,'Tour B','Somebody','2026-11-01') RETURNING id`, [B.tenantId, B.propertyId]))[0]!.id;
});
afterAll(async () => { await adminPool.end(); await ownerPool.end(); });

const codes = async (table: string, t: Seeded) => (await q<{ code: string }>(`SELECT code FROM ${table} WHERE tenant_id = $1 ORDER BY code`, [t.tenantId])).map((r) => r.code);

describe('0178 and 0179: the data steps for businesses that were already there', () => {
  it('reach them, as the schema\'s owner, and leave what a business already chose', async () => {
    await asOwner();
    // 0178: the standard group statuses, and the group made before them is Definite
    expect(await codes('group_block_status', A)).toEqual(['DEFINITE', 'INQUIRY', 'LOST', 'TENTATIVE']);
    const [g] = await q<{ code: string; holds_rooms: boolean }>(`SELECT s.code, g.holds_rooms FROM reservation_group g JOIN group_block_status s ON s.tenant_id = g.tenant_id AND s.id = g.block_status_id WHERE g.id = $1`, [ids.groupA]);
    expect(g).toEqual({ code: 'DEFINITE', holds_rooms: true });
    expect(await codes('group_block_status', B)).toEqual(['BOOKED']);                                      // its own list stays its own
    expect((await q(`SELECT block_status_id FROM reservation_group WHERE id = $1`, [ids.groupB]))[0]).toEqual({ block_status_id: null });   // no Definite there: left alone
    // 0179: the standard lists for a business with none
    expect(await codes('market_segment', A)).toEqual(['COMPLIMENTARY', 'CORPORATE', 'GOVERNMENT', 'GROUP', 'LEISURE', 'LONG_STAY', 'OTA', 'TRAVEL_AGENT']);
    expect((await codes('preference_option', A)).length).toBe(15);
    expect(await codes('vip_level', A)).toEqual(['REGULAR', 'VIP', 'VVIP']);
    expect(await codes('market_segment', B)).toEqual(['WALK_IN']); expect(await codes('vip_level', B)).toEqual(['GOLD']); expect(await codes('preference_option', B)).toEqual(['SEA_VIEW']);
    // a guest marked VIP before levels is at the VIP level; one made since, and one not VIP, as they were
    const level = async (id: string) => (await q<{ code: string | null }>(`SELECT l.code FROM guest g LEFT JOIN vip_level l ON l.tenant_id = g.tenant_id AND l.id = g.vip_level_id WHERE g.id = $1`, [id]))[0]!.code;
    expect([await level(ids.vipOld), await level(ids.vipNew), await level(ids.plain)]).toEqual(['VIP', null, null]);
    // a free part from before counting is not counted; a priced one, one someone set, and one made since stay
    const usedOn = async (id: string) => (await q<{ used_on: string }>(`SELECT used_on FROM package_part WHERE id = $1`, [id]))[0]!.used_on;
    expect([await usedOn(ids.wifi), await usedOn(ids.breakfast), await usedOn(ids.oldChosen), await usedOn(ids.freshWifi)]).toEqual(['NOT_COUNTED', 'SAME_DAY', 'NEXT_DAY', 'SAME_DAY']);
    // beds read from plain words on what was there before bed types; vague words, a type already set, and one made since stay
    const bed = async (table: string, id: string) => (await q<{ bed_type: string | null }>(`SELECT bed_type FROM ${table} WHERE id = $1`, [id]))[0]!.bed_type;
    expect([await bed('room_type', ids.twin), await bed('room_type', ids.king), await bed('room_type', ids.vague), await bed('room_type', ids.set), await bed('room_type', ids.newType), await bed('room', ids.room)])
      .toEqual(['TWIN', 'KING', null, 'DOUBLE', null, 'DOUBLE']);
    // every table is protected again
    const tables = ['tenant', 'group_block_status', 'reservation_group', 'market_segment', 'preference_option', 'vip_level', 'guest', 'package', 'package_part', 'room_type', 'room'];
    const forced = await q<{ relname: string; relforcerowsecurity: boolean }>(`SELECT relname, relforcerowsecurity FROM pg_class WHERE relname = ANY($1) AND relkind = 'r'`, [tables]);
    expect(forced.filter((r) => !r.relforcerowsecurity).map((r) => r.relname)).toEqual([]); expect(forced.length).toBe(tables.length);
  });

  it('change nothing when run again', async () => {
    const snap = async () => JSON.stringify(await q(`SELECT (SELECT count(*) FROM group_block_status WHERE tenant_id = ANY($1)) s, (SELECT count(*) FROM market_segment WHERE tenant_id = ANY($1)) m,
      (SELECT count(*) FROM preference_option WHERE tenant_id = ANY($1)) p, (SELECT count(*) FROM vip_level WHERE tenant_id = ANY($1)) v, (SELECT count(*) FROM guest WHERE tenant_id = ANY($1) AND vip_level_id IS NOT NULL) g,
      (SELECT count(*) FROM package_part WHERE tenant_id = ANY($1) AND used_on = 'NOT_COUNTED') pp, (SELECT count(*) FROM room_type WHERE tenant_id = ANY($1) AND bed_type IS NOT NULL) rt,
      (SELECT count(*) FROM reservation_group WHERE tenant_id = ANY($1) AND block_status_id IS NOT NULL) rg`, [[A.tenantId, B.tenantId]]));
    const before = await snap(); await asOwner(); expect(await snap()).toBe(before);
  });
});

describe('a migration that changes rows of a business', () => {
  // A data step on a table with forced row-level security reaches no rows unless the migration lifts the forcing first (and puts it back). Older ones
  // that did not are listed with what made them good.
  // keyed by the whole file name: two branches of work can each add a migration with the same number
  const MADE_GOOD: Record<string, string> = {
    '0127_market_segments_and_booking_alerts.sql': '0179 adds the market segments', '0130_guest_profile.sql': '0179 adds the preference choices and VIP levels and sets VIP guests',
    '0152_package_use.sql': '0179 sets the free package parts', '0161_beds_and_planned_moves.sql': '0179 reads the bed types',
    '0173_loyalty_earning.sql': 'its loyalty tables are new in the same release, so they are empty when it runs', '0177_group_statuses_wash_letters.sql': '0178 adds the group statuses and sets the groups',
  };
  it('lifts the forcing on each tenant table it reads or changes', async () => {
    const tenantTables = new Set((await q<{ table_name: string }>(`SELECT DISTINCT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'tenant_id'`)).map((r) => r.table_name));
    tenantTables.add('tenant');
    const missing: string[] = [];
    for (const f of readdirSync(MIGRATIONS_DIR).filter((n) => n.endsWith('.sql')).sort()) {
      if (MADE_GOOD[f]) continue;
      const sql = readFileSync(join(MIGRATIONS_DIR, f), 'utf8').replace(/\$\$[\s\S]*?\$\$/g, '').replace(/--[^\n]*/g, '');   // function bodies run later, as the caller
      if (/CREATE TABLE tenant\b/.test(sql)) continue;                                                                     // where the tables are made, there are no rows yet
      const touched = new Set<string>();
      for (const m of sql.matchAll(/\b(?:UPDATE|DELETE FROM)\s+([a-z_]+)/gi)) touched.add(m[1]!.toLowerCase());
      for (const m of sql.matchAll(/\bFROM\s+tenant\b/gi)) touched.add('tenant');
      for (const m of sql.matchAll(/\bCREATE TABLE\s+([a-z_]+)/gi)) touched.delete(m[1]!.toLowerCase());                        // made here: empty until the business uses it
      for (const t of touched) if (tenantTables.has(t) && !new RegExp(`ALTER TABLE ${t} NO FORCE ROW LEVEL SECURITY`, 'i').test(sql)) missing.push(`${f}: ${t}`);
    }
    expect(missing).toEqual([]);
  });
});
