import { addDays, isoWeekday } from '@hos/domain-types';
import { sql, type Transaction } from 'kysely';
import type { DB } from '@hos/db';
import { currentTenant } from '../tenancy/tenant-context.js';

/** Today for a company's money, which belongs to no one branch: the latest date any of the business's hotels has reached on its own clock. */
export async function hotelsToday(trx: Transaction<DB>, now: number): Promise<string> {
  const r = await sql<{ d: string | null }>`SELECT max((to_timestamp(${now / 1000}::float8) AT TIME ZONE timezone)::date)::text AS d FROM property WHERE tenant_id = ${currentTenant().tenantId}`.execute(trx);
  return r.rows[0]?.d ?? new Date(now).toISOString().slice(0, 10);
}

/** Payments that the company's own bank has to honour first: the money arrives days after the paper does, or not at all. */
export const INSTRUMENTS = ['CHEQUE', 'PAY_ORDER'] as const;
export const isInstrument = (method: string): boolean => (INSTRUMENTS as readonly string[]).includes(method);
/** Working days until the money of a cheque paid in at another bank, or at the bank it is drawn on, should be in the account. */
export const CLEARING_DAYS = { otherBank: 3, sameBank: 1 };

/** The names a bank goes by: "Habib Bank (HBL)" is "habib bank" and "hbl". Whole names only, so Habib Bank is never taken for Bank Al Habib. */
const names = (bank: string): Set<string> => {
  const clean = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\b(limited|ltd|pakistan|plc)\b/g, ' ').replace(/\s+/g, ' ').trim();
  const inside = [...bank.matchAll(/\(([^)]*)\)/g)].map((m) => clean(m[1]!));
  return new Set([clean(bank.replace(/\([^)]*\)/g, ' ')), ...inside].filter((x) => x.length >= 2));
};
export function sameBank(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const y = names(b); return [...names(a)].some((x) => y.has(x));
}
/** The day by which the money should be there: working days after it was paid in, Saturdays and Sundays not counted. */
export function expectedBy(depositedOn: string, same: boolean): string {
  let d = depositedOn;
  for (let left = same ? CLEARING_DAYS.sameBank : CLEARING_DAYS.otherBank; left > 0;) { d = addDays(d, 1); if (isoWeekday(d) <= 5) left--; }
  return d;
}

export type ChequeStage = 'IN_HAND' | 'CLEARING' | 'CLEARED' | 'RETURNED' | 'REJECTED';
export interface ChequeRow { method: string; status: string; drawn_on: string | null; cheque_date: string | null; deposited_on: string | null; expected_on: string | null; cleared_on: string | null; returned: boolean }
const day = (v: unknown): string | null => (v == null ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
/** What the screens show about a cheque or pay order; null for any other kind of payment. `today` tells whether the money is late. */
export function chequeView(r: ChequeRow, today: string) {
  if (!isInstrument(r.method)) return null;
  const stage: ChequeStage = r.status === 'CAPTURED' ? 'CLEARED' : r.status === 'REJECTED' ? (r.returned ? 'RETURNED' : 'REJECTED') : r.deposited_on ? 'CLEARING' : 'IN_HAND';
  const expectedOn = day(r.expected_on);
  return { stage, drawnOn: r.drawn_on, chequeDate: day(r.cheque_date), depositedOn: day(r.deposited_on), expectedOn, clearedOn: day(r.cleared_on), late: stage === 'CLEARING' && !!expectedOn && expectedOn < today };
}
