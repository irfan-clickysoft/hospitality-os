import { Injectable } from '@nestjs/common';
import type { Transaction } from 'kysely';
import type { DB } from '@hos/db';

type Hook = (trx: Transaction<DB>, propertyId: string, reservationId: string) => Promise<void>;

/**
 * What else happens, in the same transaction, once a booking's advance is fully paid. Lets the payments code stay unaware of what depends on it
 * (Revenue Protect confirms a hold that was waiting for its advance) without the two services depending on each other.
 */
@Injectable()
export class PaymentHooks {
  private readonly paid: Hook[] = [];
  onAdvancePaid(fn: Hook) { this.paid.push(fn); }
  async advancePaid(trx: Transaction<DB>, propertyId: string, reservationId: string) { for (const fn of this.paid) await fn(trx, propertyId, reservationId); }
}
