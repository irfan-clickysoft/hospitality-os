import { sql, type Kysely } from 'kysely';
import type { DB } from '@hos/db';

export interface OutboxRecord {
  id: string; tenantId: string; aggregateType: string; aggregateId: string; eventType: string;
  eventVersion: number; propertyId: string | null; businessDate: string | null; payload: unknown; createdAt: Date;
}
/** Where events go (see EventReaders). Delivery is at-least-once; readers must be idempotent (see InboxService). */
export interface EventDispatcher { dispatch(e: OutboxRecord): Promise<void> }

export interface DrainResult { dispatched: number; failed: number; deadLettered: number }

/** How long an event waits after its n-th failure: 10 s, 20 s, 40 s … at most an hour, with up to a fifth more so that many events do not come back at once. */
export const backoffMs = (attempts: number) => Math.round(Math.min(10_000 * 2 ** (attempts - 1), 3_600_000) * (1 + Math.random() * 0.2));

/**
 * Platform job (BYPASSRLS connection): hands pending outbox rows of all tenants to their readers. Several relays at once are safe (FOR UPDATE SKIP LOCKED).
 * Events of one aggregate are handed over in order: while an earlier one waits (to be tried again, or held by another relay) the later ones wait too.
 * After `maxAttempts` failures an event is parked: it no longer holds up the others, raises an alarm, and a person sends it again (cli/events.ts).
 */
export class OutboxRelay {
  constructor(
    private readonly admin: Kysely<DB> | null,
    private readonly dispatcher: EventDispatcher,
    private readonly maxAttempts = 8,
    private readonly wait: (attempts: number) => number = backoffMs,
  ) {}

  async drainOnce(limit = 100): Promise<DrainResult> {
    if (!this.admin) throw new Error('Outbox relay requires DATABASE_URL_ADMIN');
    const result: DrainResult = { dispatched: 0, failed: 0, deadLettered: 0 };
    await this.admin.transaction().execute(async (trx) => {
      const rows = (await sql<{
        seq: string; tenant_id: string; id: string; aggregate_type: string; aggregate_id: string; event_type: string; event_version: number;
        property_id: string | null; business_date: string | null; payload: unknown; created_at: Date; attempts: number;
      }>`SELECT seq::text AS seq, tenant_id, id, aggregate_type, aggregate_id, event_type, event_version, property_id,
                to_char(business_date,'YYYY-MM-DD') AS business_date, payload, created_at, attempts
         FROM outbox_event e
         WHERE published_at IS NULL AND dead_lettered_at IS NULL AND next_attempt_at <= clock_timestamp()
           AND NOT EXISTS (SELECT 1 FROM outbox_event w WHERE w.tenant_id = e.tenant_id AND w.aggregate_type = e.aggregate_type AND w.aggregate_id = e.aggregate_id AND w.seq < e.seq
                             AND w.published_at IS NULL AND w.dead_lettered_at IS NULL AND w.next_attempt_at > clock_timestamp())
         ORDER BY e.seq
         LIMIT ${limit}
         FOR UPDATE SKIP LOCKED`.execute(trx)).rows;
      if (!rows.length) return;

      // an earlier event of the same aggregate that is not in this batch is in another relay's hands: leave its later ones for the next pass
      const seqs = rows.map((r) => r.seq);
      const key = (r: { tenant_id: string; aggregate_type: string; aggregate_id: string }) => `${r.tenant_id}|${r.aggregate_type}|${r.aggregate_id}`;
      const blocked = new Set((await sql<{ tenant_id: string; aggregate_type: string; aggregate_id: string }>`
        SELECT DISTINCT e.tenant_id, e.aggregate_type, e.aggregate_id FROM outbox_event e
        WHERE e.seq = ANY(${seqs}::bigint[]) AND e.published_at IS NULL AND e.dead_lettered_at IS NULL
          AND EXISTS (SELECT 1 FROM outbox_event w WHERE w.tenant_id = e.tenant_id AND w.aggregate_type = e.aggregate_type AND w.aggregate_id = e.aggregate_id AND w.seq < e.seq
                        AND w.published_at IS NULL AND w.dead_lettered_at IS NULL AND NOT (w.seq = ANY(${seqs}::bigint[])))`.execute(trx)).rows.map(key));
      const done: string[] = [];
      for (const r of rows) {
        if (blocked.has(key(r))) continue;
        try {
          await this.dispatcher.dispatch({
            id: r.id, tenantId: r.tenant_id, aggregateType: r.aggregate_type, aggregateId: r.aggregate_id, eventType: r.event_type,
            eventVersion: r.event_version, propertyId: r.property_id, businessDate: r.business_date, payload: r.payload, createdAt: r.created_at,
          });
          done.push(r.seq);
        } catch (e) {
          blocked.add(key(r));
          const attempts = r.attempts + 1;
          const dead = attempts >= this.maxAttempts;
          await sql`UPDATE outbox_event SET attempts = ${attempts}, last_error = ${String((e as Error)?.message ?? e).slice(0, 500)}, next_attempt_at = clock_timestamp() + ${this.wait(attempts)} * interval '1 millisecond',
                    dead_lettered_at = ${dead ? sql`now()` : null} WHERE seq = ${r.seq}::bigint AND published_at IS NULL AND dead_lettered_at IS NULL`.execute(trx);
          result.failed++;
          if (dead) result.deadLettered++;
        }
      }
      if (done.length) await sql`UPDATE outbox_event SET published_at = now(), last_error = NULL WHERE seq = ANY(${done}::bigint[]) AND published_at IS NULL AND dead_lettered_at IS NULL`.execute(trx);
      result.dispatched = done.length;
    });
    return result;
  }

  /** Hands over everything that is due, batch by batch. */
  async drain(limit = 200, maxBatches = 100): Promise<DrainResult> {
    const all: DrainResult = { dispatched: 0, failed: 0, deadLettered: 0 };
    for (let k = 0; k < maxBatches; k++) {
      const r = await this.drainOnce(limit);
      all.dispatched += r.dispatched; all.failed += r.failed; all.deadLettered += r.deadLettered;
      if (r.dispatched + r.failed === 0) break;
    }
    return all;
  }
}
