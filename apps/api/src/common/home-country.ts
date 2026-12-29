import { sql, type Transaction } from 'kysely';
import type { DB } from '@hos/db';

/** The country whose nationals are local guests of the current business (business_country(), migration 0189). */
export async function homeCountry(trx: Transaction<DB>): Promise<string> {
  return (await sql<{ c: string }>`SELECT business_country() AS c`.execute(trx)).rows[0]!.c;
}

/** How a message names a local guest of that country. */
export const localGuest = (home: string): string => (home === 'PK' ? 'Pakistani' : 'local');
