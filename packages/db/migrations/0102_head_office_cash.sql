-- 0102 Head office keeps a Cash Book too: the cash the branches hand over, and what head office does with it (banks it, spends it,
-- issues it as petty cash). It is the Cash Book with no branch, with an opening balance of its own. Petty cash always belongs to a branch.
DO $$ DECLARE c text; BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'book_entry'::regclass AND contype = 'c'
             AND pg_get_constraintdef(oid) = 'CHECK (((book = ''BANK''::text) OR (property_id IS NOT NULL)))' LOOP
    EXECUTE format('ALTER TABLE book_entry DROP CONSTRAINT %I', c);
  END LOOP;
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'book_opening'::regclass AND contype = 'c'
             AND pg_get_constraintdef(oid) LIKE '%payment_account_id IS NOT NULL%' LOOP
    EXECUTE format('ALTER TABLE book_opening DROP CONSTRAINT %I', c);
  END LOOP;
END $$;

ALTER TABLE book_entry ADD CONSTRAINT book_entry_petty_branch CHECK (book <> 'PETTY' OR property_id IS NOT NULL);
ALTER TABLE book_opening ADD CONSTRAINT book_opening_owner
  CHECK ((book = 'BANK' AND payment_account_id IS NOT NULL AND property_id IS NULL) OR (book = 'CASH' AND payment_account_id IS NULL));
CREATE UNIQUE INDEX book_opening_head_office_uq ON book_opening (tenant_id) WHERE book = 'CASH' AND property_id IS NULL;

-- the head-office book reads every branch's handovers by date
CREATE INDEX cash_handover_date_idx ON cash_handover (tenant_id, business_date);
