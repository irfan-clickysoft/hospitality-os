import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@hos/db';
import { URLS } from './env.js';

/** The demonstration hotels load through the API's own routes, so a rule that changes there can break them: this loads a short one and looks at what came out. */
const api = fileURLToPath(new URL('..', import.meta.url));
const slug = `demo-${Date.now().toString(36)}`;
const run = (env: Record<string, string> = {}) => spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/seed-demo-hotel.ts'], { cwd: api, encoding: 'utf8', env: { ...process.env, NODE_ENV: 'test', DATABASE_URL_APP: URLS.app, DATABASE_URL_ADMIN: URLS.admin, DEMO_HOTEL_SLUG: slug, DEMO_HOTEL_DAYS: '8', DEMO_HOTEL_PASSWORD: 'a-demo-password-for-tests', ...env } });
const admin = createDb(URLS.admin, 2);
let out = '';
beforeAll(() => { const r = run(); out = r.stdout + r.stderr; expect(r.status, out.slice(-3000)).toBe(0); }, 120_000);
afterAll(() => admin.destroy());

describe('the demonstration hotels', () => {
  const count = async (q: ReturnType<typeof sql<{ n: number }>>) => (await q.execute(admin)).rows[0]!.n;
  it('load whole: every part was accepted by the rules', () => { expect(out).toContain('0 left out'); });
  it('work in dollars throughout', async () => {
    for (const t of ['folio_posting', 'payment_account', 'company', 'voucher', 'property']) {
      const n = (w: string) => count(sql<{ n: number }>`SELECT count(*)::int AS n FROM ${sql.table(t)} x JOIN tenant t ON t.id = x.tenant_id WHERE t.slug = ${slug} AND ${sql.raw(w)}`);
      expect(await n("x.currency <> 'USD'"), t).toBe(0); expect(await n("x.currency = 'USD'"), t).toBeGreaterThan(0);
    }
  });
  it('have guests in the house, gone and still to come, and never two in one room', async () => {
    const by = (await sql<{ status: string; n: number }>`SELECT r.status, count(*)::int AS n FROM reservation r JOIN tenant t ON t.id = r.tenant_id WHERE t.slug = ${slug} GROUP BY 1`.execute(admin)).rows;
    for (const s of ['CHECKED_IN', 'CHECKED_OUT', 'CONFIRMED']) expect(by.find((x) => x.status === s)?.n ?? 0, s).toBeGreaterThan(5);
    expect(await count(sql<{ n: number }>`SELECT count(*)::int AS n FROM (SELECT a.room_id FROM room_assignment a JOIN tenant t ON t.id = a.tenant_id WHERE t.slug = ${slug} AND a.status = 'IN_HOUSE' GROUP BY 1 HAVING count(*) > 1) x`)).toBe(0);
  });
  it('are left alone by a second run, and refuse a real system', () => {
    const again = run(); expect(again.status).toBe(0); expect(again.stdout).toContain('already exists');
    const live = run({ NODE_ENV: 'production', HOS_TEST_COPY: '0', DEMO_HOTEL_SLUG: `${slug}-x` }); expect(live.status).not.toBe(0); expect(live.stderr).toContain('test copies only');
  }, 30_000);
});
