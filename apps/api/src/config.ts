/**
 * What this server does. `api`: answers people. `worker`: runs the background jobs (and answers only the health and metrics addresses).
 * `all` (ROLE not set): both, for an installation with one server. Several servers may run jobs; each job still runs once per turn.
 */
export type Role = 'api' | 'worker' | 'all';
export interface AppConfig { databaseUrlApp: string; databaseUrlAdmin?: string; port: number; role: Role }

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const databaseUrlApp = env.DATABASE_URL_APP;
  if (!databaseUrlApp) throw new Error('DATABASE_URL_APP is required');
  const role = env.ROLE?.trim() || 'all';
  if (role !== 'api' && role !== 'worker' && role !== 'all') throw new Error(`ROLE must be api, worker or all (or not set); it is "${role}"`);
  return { databaseUrlApp, databaseUrlAdmin: env.DATABASE_URL_ADMIN, port: Number(env.PORT ?? 3000), role };
}
