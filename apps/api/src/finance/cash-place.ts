import { sql, type Transaction } from 'kysely';
import type { DB } from '@hos/db';

/** Joined to `cash_handover h`: `mv` is the last correction of where its cash went, if there is one (a handover itself is never edited). */
export const placeJoin = sql`LEFT JOIN LATERAL (SELECT m.n, m.cash_account_id FROM cash_handover_move m WHERE m.tenant_id = h.tenant_id AND m.handover_id = h.id ORDER BY m.n DESC LIMIT 1) mv ON true`;
/** The cash account a handover's cash went to; NULL is head office. Needs `placeJoin`. */
export const place = sql<string | null>`(CASE WHEN mv.n IS NULL THEN h.cash_account_id ELSE mv.cash_account_id END)`;

/** Held while a handover is posted to the ledger or its cash is moved, so the two never cross: whichever comes second sees what the first did. (A handover is never edited, so its row is not locked.) */
export const holdHandover = (trx: Transaction<DB>, id: string) => sql`SELECT pg_advisory_xact_lock(hashtext(${`cash_handover:${id}`}))`.execute(trx);

/** The branches that hand their cash over to an account. Its book belongs to them together: a branch role sees it only when it covers them all. */
export async function branchesOf(trx: Transaction<DB>, cashAccountId: string): Promise<string[]> {
  return (await trx.selectFrom('cash_account_branch').select('property_id').where('cash_account_id', '=', cashAccountId).orderBy('property_id').execute()).map((x) => x.property_id);
}
