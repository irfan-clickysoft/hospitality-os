import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { PRIVATE_PROXIES, loadConfig, trustProxyFrom } from '../src/config.js';
import { adminDb, createTestApp, provision } from './harness.js';

/** Who the client is, as the sign-in limits count it and the audit trail records it: only a proxy on a private network may say. */
describe('client address', () => {
  let app: NestFastifyApplication; let T: Awaited<ReturnType<typeof provision>>; let n = 0;
  beforeAll(async () => { app = await createTestApp({ realAuth: true, trustProxy: loadConfig({ DATABASE_URL_APP: 'postgres://x' }).trustProxy }); T = await provision(app, 'clientip'); });
  afterAll(async () => { await app.close(); });

  /** A failed sign-in from `from`, carrying the header `xff`; returns the address its audit row holds. */
  async function seenAs(from: string, xff?: string) {
    const email = `nobody${++n}@clientip.test`;
    const user = await adminDb.insertInto('staff_user').values({ tenant_id: T.tenantId, email, full_name: `Nobody ${n}`, password_hash: 'x', status: 'ACTIVE' }).returning('id').executeTakeFirstOrThrow();
    const r = await app.inject({ method: 'POST', url: '/v1/auth/login', remoteAddress: from, headers: xff ? { 'x-forwarded-for': xff } : {}, payload: { tenant: 'clientip', email, password: 'not the password at all' } });
    expect(r.statusCode, r.body).toBe(401);
    const row = await adminDb.selectFrom('audit_log').select('ip').where('tenant_id', '=', T.tenantId).where('actor_id', '=', user.id).where('action', '=', 'auth.login_failed').executeTakeFirstOrThrow();
    return String(row.ip);
  }

  it('a client on the internet cannot name another address; a proxy on the private network can, and only its own hop counts', async () => {
    expect(await seenAs('203.0.113.9', '198.51.100.7')).toBe('203.0.113.9');                       // sent straight to the API: the header is ignored
    expect(await seenAs('203.0.113.9')).toBe('203.0.113.9');
    expect(await seenAs('172.18.0.4', '198.51.100.7')).toBe('198.51.100.7');                       // Caddy in front, on the Docker network
    expect(await seenAs('10.0.1.20', '192.0.2.66, 198.51.100.8')).toBe('198.51.100.8');            // a load balancer that adds to what the client sent
    expect(await seenAs('127.0.0.1', '198.51.100.9')).toBe('198.51.100.9');
  });

  it('TRUST_PROXY: unset is the private networks; true, false, a number of hops or a list of addresses', () => {
    expect(trustProxyFrom(undefined)).toBe(PRIVATE_PROXIES); expect(trustProxyFrom(' ')).toBe(PRIVATE_PROXIES);
    expect(trustProxyFrom('true')).toBe(true); expect(trustProxyFrom('false')).toBe(false); expect(trustProxyFrom('2')).toBe(2);
    expect(trustProxyFrom('10.0.0.0/8, 172.16.0.0/12 ,loopback')).toBe('10.0.0.0/8,172.16.0.0/12,loopback');
    expect(() => trustProxyFrom('everyone; rm')).toThrow(/TRUST_PROXY must be/);
  });
});
