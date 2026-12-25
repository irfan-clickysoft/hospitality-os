import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../src/migrate.js';
import { adminPool, appPool, asTenant, ownerPool, seedTenant, type Seeded } from './helpers.js';

/** What 0124 promises by itself, whatever the API does: published policies never change, records are kept as written, an invalid card needs evidence, and the undo script works. */
let A: Seeded, B: Seeded; let other: string; let booking: string;
beforeAll(async () => {
  A = await seedTenant(`rp-a-${randomUUID().slice(0, 8)}`); B = await seedTenant(`rp-b-${randomUUID().slice(0, 8)}`);
  other = (await adminPool.query(`INSERT INTO staff_user (tenant_id, email, full_name) VALUES ($1,$2,'Second Person') RETURNING id`, [A.tenantId, `${randomUUID()}@rp.test`])).rows[0].id;
  const g = (await adminPool.query(`INSERT INTO guest (tenant_id, full_name) VALUES ($1,'A Guest') RETURNING id`, [A.tenantId])).rows[0].id;
  booking = (await adminPool.query(`INSERT INTO reservation (tenant_id, property_id, confirmation_no, guest_id, status, source, channel, residency, currency)
    VALUES ($1,$2,$3,$4,'CONFIRMED','OTA_BOOKING_COM','OTA','RESIDENT','PKR') RETURNING id`, [A.tenantId, A.propertyId, `RP-${randomUUID().slice(0, 6)}`, g])).rows[0].id;
});
afterAll(async () => { await adminPool.end(); await appPool.end(); await ownerPool.end(); });

/** As the runtime role, in tenant A, committed (the helper's asTenant always rolls back). */
async function inA<T>(fn: (q: (sql: string, args?: unknown[]) => Promise<{ rows: any[] }>) => Promise<T>): Promise<T> {
  const c = await appPool.connect();
  try {
    await c.query('BEGIN'); await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [A.tenantId]);
    const out = await fn((sql, args) => c.query(sql, args as never));
    await c.query('COMMIT'); return out;
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
const REQ = JSON.stringify({ method: 'FIRST_NIGHT', due: { at: 'BOOKING', withinHours: 24 } });

describe('0124: payment policies', () => {
  it('a published policy cannot be changed, published by its author, unretired or deleted; a draft can be deleted', async () => {
    const key = `p-${randomUUID().slice(0, 8)}`;
    const id = await inA(async (q) => (await q(`INSERT INTO payment_policy (tenant_id, policy_key, version, name, requirement, created_by) VALUES ($1,$2,1,'Deposit','${REQ}',$3) RETURNING id`, [A.tenantId, key, A.userId])).rows[0].id as string);
    await expect(inA((q) => q(`UPDATE payment_policy SET status = 'PUBLISHED', published_by = $1, published_at = now() WHERE id = $2`, [A.userId, id]))).rejects.toThrow(/check constraint/);
    await inA((q) => q(`UPDATE payment_policy SET name = 'Deposit, first night' WHERE id = $1`, [id]));                // a draft can still be edited
    await inA((q) => q(`UPDATE payment_policy SET status = 'PUBLISHED', published_by = $1, published_at = now() WHERE id = $2`, [other, id]));
    await expect(inA((q) => q(`UPDATE payment_policy SET requirement = '{"method":"FULL","due":{"at":"BOOKING","withinHours":1}}' WHERE id = $1`, [id]))).rejects.toThrow(/cannot be changed/);
    await expect(inA((q) => q(`UPDATE payment_policy SET priority = 50 WHERE id = $1`, [id]))).rejects.toThrow(/cannot be changed/);
    await expect(inA((q) => q(`DELETE FROM payment_policy WHERE id = $1`, [id]))).rejects.toThrow(/retire it instead/);
    // a second published version of the same policy is refused while the first stands
    await expect(inA((q) => q(`INSERT INTO payment_policy (tenant_id, policy_key, version, name, requirement, status, created_by, published_by, published_at) VALUES ($1,$2,2,'Deposit','${REQ}','PUBLISHED',$3,$4,now())`, [A.tenantId, key, A.userId, other]))).rejects.toThrow(/payment_policy_one_published/);
    await inA((q) => q(`UPDATE payment_policy SET status = 'RETIRED', retired_by = $1, retired_at = now() WHERE id = $2`, [other, id]));
    await expect(inA((q) => q(`UPDATE payment_policy SET status = 'PUBLISHED', retired_by = NULL, retired_at = NULL WHERE id = $1`, [id]))).rejects.toThrow(/stays retired/);
    const draft = await inA(async (q) => (await q(`INSERT INTO payment_policy (tenant_id, policy_key, version, name, requirement, created_by) VALUES ($1,$2,2,'Deposit','${REQ}',$3) RETURNING id`, [A.tenantId, key, A.userId])).rows[0].id as string);
    await inA((q) => q(`DELETE FROM payment_policy WHERE id = $1`, [draft]));
  });
  it('another business sees none of it', async () => {
    const n = await asTenant(B.tenantId, (c) => c.query(`SELECT count(*)::int AS n FROM payment_policy`));
    expect(n.rows[0].n).toBe(0);
  });
});

describe('0124: records are kept as written', () => {
  it('booking terms, calls, exceptions and case steps cannot be changed or removed', async () => {
    await inA((q) => q(`INSERT INTO reservation_payment_terms (tenant_id, reservation_id, version, property_id, reason, basis, responsibility, required_minor, terms) VALUES ($1,$2,1,$3,'BOOKED','RATE_PLAN','PAY_AT_PROPERTY',0,'{}')`, [A.tenantId, booking, A.propertyId]));
    await expect(inA((q) => q(`UPDATE reservation_payment_terms SET required_minor = 5 WHERE reservation_id = $1`, [booking]))).rejects.toThrow(/append-only|permission denied/);
    await expect(adminPool.query(`DELETE FROM reservation_payment_terms WHERE reservation_id = $1`, [booking])).rejects.toThrow(/append-only/);
    await inA((q) => q(`INSERT INTO rp_contact_log (tenant_id, property_id, reservation_id, contact_how, outcome, created_by) VALUES ($1,$2,$3,'PHONE','NO_ANSWER',$4)`, [A.tenantId, A.propertyId, booking, A.userId]));
    await expect(adminPool.query(`UPDATE rp_contact_log SET outcome = 'ARRIVAL_CONFIRMED' WHERE reservation_id = $1`, [booking])).rejects.toThrow(/append-only/);
    await expect(inA((q) => q(`INSERT INTO rp_contact_log (tenant_id, property_id, reservation_id, contact_how, outcome, created_by) VALUES ($1,$2,$3,'PHONE','PAYMENT_PROMISED',$4)`, [A.tenantId, A.propertyId, booking, A.userId]))).rejects.toThrow(/check constraint/);
    await expect(inA((q) => q(`INSERT INTO rp_exception (tenant_id, property_id, reservation_id, kind, reason_code, note, created_by) VALUES ($1,$2,$3,'EXTEND','GUEST_IN_CONTACT','Calls back tomorrow',$4)`, [A.tenantId, A.propertyId, booking, A.userId]))).rejects.toThrow(/check constraint/);
  });
});

describe('0124: OTA cases and terms', () => {
  it('an invalid card needs a real card failure, how it was found and what was seen', async () => {
    const open = (extra: string) => inA((q) => q(`INSERT INTO rp_case (tenant_id, seq, property_id, reservation_id, kind, source, opened_by${extra ? ', card_failure, validated_via, evidence' : ''})
      VALUES ($1,(SELECT coalesce(max(seq),0)+1 FROM rp_case WHERE tenant_id = $1),$2,$3,'INVALID_CARD','OTA_BOOKING_COM',$4${extra})`, [A.tenantId, A.propertyId, booking, A.userId]));
    await expect(open('')).rejects.toThrow(/check constraint/);
    await expect(open(`, 'LINK_NOT_PAID', 'CARD_TERMINAL', 'Declined'`)).rejects.toThrow(/check constraint/);
    await expect(open(`, 'DECLINED_BY_ISSUER', 'CARD_TERMINAL', NULL`)).rejects.toThrow(/check constraint/);
    await expect(open(`, 'DECLINED_BY_ISSUER', 'CARD_TERMINAL', '   '`)).rejects.toThrow(/check constraint/);
    await open(`, 'DECLINED_BY_ISSUER', 'CARD_TERMINAL', 'Terminal said: declined, do not honour'`);
    await expect(open(`, 'EXPIRED', 'OTA_CARD_TOOL', 'Expired 08/26'`)).rejects.toThrow(/rp_case_one_open/);       // one open case of a kind per booking
  });
  it('payment requests to an OTA\'s guests are allowed only once somebody has read the contract and said where', async () => {
    const set = (allowed: string, checked: boolean, note: string | null) => inA((q) => q(`INSERT INTO channel_payment_profile (tenant_id, property_id, source, collection, off_platform_requests, terms_note, terms_checked_by, terms_checked_at, updated_by)
      VALUES ($1,$2,'OTA_AGODA','PROPERTY_COLLECTS',$3,$4,$5,$6,$7) ON CONFLICT (tenant_id, property_id, source) DO UPDATE SET off_platform_requests = EXCLUDED.off_platform_requests, terms_note = EXCLUDED.terms_note, terms_checked_by = EXCLUDED.terms_checked_by, terms_checked_at = EXCLUDED.terms_checked_at`,
      [A.tenantId, A.propertyId, allowed, note, checked ? A.userId : null, checked ? new Date() : null, A.userId]));
    await set('UNCONFIRMED', false, null);
    await expect(set('ALLOWED', false, null)).rejects.toThrow(/check constraint/);
    await expect(set('ALLOWED', true, null)).rejects.toThrow(/check constraint/);
    await expect(set('ALLOWED', true, '  ')).rejects.toThrow(/check constraint/);
    await set('ALLOWED', true, 'Agoda contract §7.2, read 20 Dec');
  });
  it('a business cannot give itself a plan', async () => {
    await expect(inA((q) => q(`INSERT INTO revenue_protect_plan (tenant_id, tier, set_by) VALUES ($1,'ENTERPRISE','me')`, [A.tenantId]))).rejects.toThrow(/permission denied/);
  });
});

describe('0124: undo', () => {
  it('the rollback script removes all of it, and the migration applies again after it', async () => {
    const up = readFileSync(join(MIGRATIONS_DIR, '0124_revenue_protect.sql'), 'utf8');
    const down = readFileSync(join(MIGRATIONS_DIR, '..', 'rollback', '0124_revenue_protect.down.sql'), 'utf8');
    const tables = `SELECT count(*)::int AS n FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relname IN ('revenue_protect_plan','payment_policy','reservation_payment_terms','channel_payment_profile','rp_settings','rp_task','rp_contact_log','rp_exception','rp_case','rp_case_event')`;
    const c = await ownerPool.connect();
    try {
      await c.query('BEGIN');
      await c.query(down);
      expect((await c.query(tables)).rows[0].n).toBe(0);
      expect((await c.query(`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'reservation' AND column_name = 'confirm_on_payment'`)).rows[0].n).toBe(0);
      expect((await c.query(`SELECT count(*)::int AS n FROM permission WHERE key LIKE 'revenue\\_protect.%'`)).rows[0].n).toBe(0);
      expect((await c.query(`SELECT relforcerowsecurity AS f FROM pg_class WHERE relname = 'role_permission'`)).rows[0].f).toBe(true);
      await c.query(up);
      expect((await c.query(tables)).rows[0].n).toBe(10);
    } finally { await c.query('ROLLBACK'); c.release(); }
  });
});
