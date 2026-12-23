import { sql, type Kysely } from 'kysely';
import type { DB } from '@hos/db';

export async function parkedEvents(admin: Kysely<DB>, limit = 200) {
  return (await sql<{ id: string; tenant_id: string; event_type: string; event_version: number; created_at: Date; dead_lettered_at: Date; attempts: number; last_error: string | null }>`
    SELECT id, tenant_id, event_type, event_version, created_at, dead_lettered_at, attempts, last_error FROM outbox_event WHERE dead_lettered_at IS NOT NULL AND published_at IS NULL ORDER BY seq LIMIT ${limit}`.execute(admin)).rows;
}
/** Puts parked events back in the queue with a clean count of tries. */
export async function retryParked(admin: Kysely<DB>, ids: string[] | 'all'): Promise<number> {
  const r = await sql`UPDATE outbox_event SET dead_lettered_at = NULL, attempts = 0, next_attempt_at = now() WHERE dead_lettered_at IS NOT NULL AND published_at IS NULL ${ids === 'all' ? sql`` : sql`AND id = ANY(${ids}::uuid[])`}`.execute(admin);
  return Number(r.numAffectedRows ?? 0n);
}
