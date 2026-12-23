import { Inject, Injectable } from '@nestjs/common';
import type { Transaction } from 'kysely';
import type { DB } from '@hos/db';
import { TenantDb } from '../db/tenant-db.js';
import { runWithTenant } from '../tenancy/tenant-context.js';
import { InboxService } from './inbox.service.js';
import type { EventDispatcher, OutboxRecord } from './outbox.relay.js';

/** Receipts of event readers start with this, so the clean-up can tell them from receipts of messages that came from outside. */
export const READER_PREFIX = 'event:';

export interface EventReader {
  /** Never rename it: the receipts carry this name, and a new name would read old events again. */
  name: string;
  events: readonly string[];
  /** Runs in the event's own business, in one transaction with the receipt: an event is read once, or not at all. Throwing means "try again later". */
  read(trx: Transaction<DB>, e: OutboxRecord): Promise<void>;
}

/** Hands each event to the readers that asked for its type. Nothing reads events yet: guest messages (P1-13) and the channel sender (Phase 2) will register here. */
@Injectable()
export class EventReaders implements EventDispatcher {
  private readonly readers: EventReader[] = [];
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(InboxService) private readonly inbox: InboxService) {}

  register(r: EventReader) {
    if (this.readers.some((x) => x.name === r.name)) throw new Error(`An event reader named "${r.name}" is already registered`);
    this.readers.push(r);
  }
  async dispatch(e: OutboxRecord): Promise<void> {
    for (const r of this.readers) {
      if (!r.events.includes(e.eventType)) continue;
      await runWithTenant({ tenantId: e.tenantId, requestId: `event:${e.id}` }, () => this.tdb.tx((trx) => this.inbox.once(trx, e.tenantId, READER_PREFIX + r.name, e.id, () => r.read(trx, e))));
    }
  }
}
