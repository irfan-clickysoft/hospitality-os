-- 0150 Puts the checks on bill lines right where 0012 may have left them wrong. 0012 replaced the sign rule (a tax line could not be negative) by dropping
-- "the check that names DEPOSIT_RECEIVED", but the list of posting types names it too, and 0012 dropped whichever of the two the catalog gave first.
-- Where that was the list, the old sign rule stayed, so a discount on a taxed charge was refused (its tax is negative), and no posting type was checked.
-- Where 0012 took the sign rule, as intended, this changes nothing.
DO $$
DECLARE c text;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'folio_posting'::regclass AND contype = 'c' AND conname <> 'folio_posting_sign_check'
      AND pg_get_constraintdef(oid) LIKE '%''TAX''::text THEN (amount_minor >= 0)%' LOOP
    EXECUTE format('ALTER TABLE folio_posting DROP CONSTRAINT %I', c);
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'folio_posting'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%posting_type = ANY%') THEN
    ALTER TABLE folio_posting ADD CONSTRAINT folio_posting_posting_type_check
      CHECK (posting_type IN ('CHARGE','TAX','DISCOUNT','PAYMENT','DEPOSIT_RECEIVED','REFUND','ADJUSTMENT','REVERSAL'));
  END IF;
END $$;
