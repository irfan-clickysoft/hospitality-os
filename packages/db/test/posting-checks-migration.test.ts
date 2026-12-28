import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../src/migrate.js';
import { ownerPool } from './helpers.js';

/** 0012 meant to replace the sign rule on bill lines, but could drop the list of posting types instead (both name DEPOSIT_RECEIVED); 0142 puts that right. */
describe('migration 0150: the checks on bill lines', () => {
  const OLD_SIGN = `CHECK (CASE posting_type WHEN 'CHARGE' THEN amount_minor > 0 WHEN 'TAX' THEN amount_minor >= 0 WHEN 'REFUND' THEN amount_minor > 0
    WHEN 'DISCOUNT' THEN amount_minor < 0 WHEN 'PAYMENT' THEN amount_minor < 0 WHEN 'DEPOSIT_RECEIVED' THEN amount_minor < 0 ELSE amount_minor <> 0 END)`;
  const checks = async (c: { query: (q: string) => Promise<{ rows: Array<{ def: string }> }> }) =>
    (await c.query(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'folio_posting'::regclass AND contype = 'c' ORDER BY 1`)).rows.map((r) => r.def);
  const run = (c: { query: (q: string) => Promise<unknown> }) => c.query(readFileSync(join(MIGRATIONS_DIR, '0150_folio_posting_checks.sql'), 'utf8'));

  it('where 0012 dropped the list of posting types, drops the old sign rule and puts the list back', async () => {
    const c = await ownerPool.connect();
    try {
      await c.query('BEGIN');
      const right = await checks(c);
      await c.query('ALTER TABLE folio_posting DROP CONSTRAINT folio_posting_posting_type_check');                     // as 0012 left it when the list came first
      await c.query(`ALTER TABLE folio_posting ADD CONSTRAINT folio_posting_check ${OLD_SIGN}`);
      expect((await checks(c)).some((d) => d.includes(`'TAX'::text THEN (amount_minor >= 0)`))).toBe(true);
      await run(c);
      expect(await checks(c)).toEqual(right);
      await run(c);                                                                                                   // and again: nothing more to do
      expect(await checks(c)).toEqual(right);
    } finally { await c.query('ROLLBACK'); c.release(); }
  });

  it('where 0012 dropped the old sign rule, as meant, changes nothing', async () => {
    const c = await ownerPool.connect();
    try {
      await c.query('BEGIN');
      const before = await checks(c);
      expect(before.some((d) => d.includes('posting_type = ANY'))).toBe(true);
      expect(before.some((d) => d.includes(`'TAX'::text THEN (amount_minor >= 0)`))).toBe(false);
      await run(c);
      expect(await checks(c)).toEqual(before);
    } finally { await c.query('ROLLBACK'); c.release(); }
  });
});
