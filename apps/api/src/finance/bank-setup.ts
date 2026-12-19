import { HttpException } from '@nestjs/common';
import type { Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { currentTenant } from '../tenancy/tenant-context.js';

/**
 * How the books use a bank account: what kind of account, what it is for, and which branches pay into it or from it.
 * One definition for Finance → Banks and for adding the account under Administration → Accounts, so the two never drift.
 */
export const BankSetup = z.object({
  accountType: z.enum(['CURRENT', 'SAVINGS', 'OTHER']), purpose: z.enum(['COLLECTIONS', 'EXPENSES', 'BOTH', 'PAYROLL', 'REFUNDS', 'OTHER']),
  branchIds: z.array(z.string().uuid()).min(1).max(50),
}).strict();
export type BankSetupInput = z.infer<typeof BankSetup>;

/** Writes the setup in the caller's transaction (the caller checks the right to do it and records the audit entry). */
export async function applyBankSetup(trx: Transaction<DB>, accountId: string, i: BankSetupInput) {
  const ids = [...new Set(i.branchIds)];
  const found = await trx.selectFrom('property').select('id').where('id', 'in', ids).execute();
  if (found.length !== ids.length) throw new HttpException({ code: 'BRANCH_UNKNOWN', message: 'One of the branches does not exist' }, 400);
  await trx.updateTable('payment_account').set({ account_type: i.accountType, purpose: i.purpose } as never).where('id', '=', accountId).execute();
  await trx.deleteFrom('payment_account_branch').where('payment_account_id', '=', accountId).execute();
  await trx.insertInto('payment_account_branch').values(ids.map((b) => ({ tenant_id: currentTenant().tenantId, payment_account_id: accountId, property_id: b })) as never).execute();
}
