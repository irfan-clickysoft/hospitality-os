/**
 * What this server does. `api`: answers people. `worker`: runs the background jobs (and answers only the health and metrics addresses).
 * `all` (ROLE not set): both, for an installation with one server. Several servers may run jobs; each job still runs once per turn.
 */
export type Role = 'api' | 'worker' | 'all';
export interface AppConfig { databaseUrlApp: string; databaseUrlAdmin?: string; port: number; role: Role; trustProxy: TrustProxy }
/** Fastify's `trustProxy`: which hops may say who the client is (X-Forwarded-For). */
export type TrustProxy = boolean | number | string;

/**
 * Only a proxy on this machine or a private network (Caddy in front of the API, a load balancer inside the VPC) may say who the client is.
 * Trusting every sender let anyone choose the address that the sign-in limits count and the audit trail records, by sending the header themselves.
 * TRUST_PROXY overrides it: `true` or `false`, a number of hops, or addresses and ranges separated by commas (with loopback, linklocal, uniquelocal).
 */
export const PRIVATE_PROXIES = 'loopback,linklocal,uniquelocal';
export function trustProxyFrom(v: string | undefined): TrustProxy {
  const t = v?.trim();
  if (!t) return PRIVATE_PROXIES;
  if (t === 'true' || t === 'false') return t === 'true';
  if (/^\d+$/.test(t)) return Number(t);
  if (!/^[0-9a-zA-Z.:/,\s]+$/.test(t)) throw new Error(`TRUST_PROXY must be true, false, a number of hops or a list of addresses; it is "${t}"`);
  return t.split(',').map((x) => x.trim()).filter(Boolean).join(',');
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const databaseUrlApp = env.DATABASE_URL_APP;
  if (!databaseUrlApp) throw new Error('DATABASE_URL_APP is required');
  const role = env.ROLE?.trim() || 'all';
  if (role !== 'api' && role !== 'worker' && role !== 'all') throw new Error(`ROLE must be api, worker or all (or not set); it is "${role}"`);
  // the sign-in issuer and the MCP address: without it, apps would be told a development address
  if (env.MCP_ENABLED === '1' && env.NODE_ENV === 'production' && !env.PUBLIC_BASE_URL?.trim()) throw new Error('PUBLIC_BASE_URL is required when MCP_ENABLED=1 in production');
  return { databaseUrlApp, databaseUrlAdmin: env.DATABASE_URL_ADMIN, port: Number(env.PORT ?? 3000), role, trustProxy: trustProxyFrom(env.TRUST_PROXY) };
}
