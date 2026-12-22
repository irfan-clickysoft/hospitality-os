-- 0101 Bank Book, Cash Book and Petty Cash entries post to the ledger once ledger posting is on (Finance → PMS posting):
-- an expense or other receipt against the ledger account it is for, a move between books from one money account to the other,
-- and a void the other way round. The account is chosen when the entry is made (the expense head) and can be corrected later.
ALTER TABLE book_entry
  ADD COLUMN gl_account_id uuid,
  ADD FOREIGN KEY (tenant_id, gl_account_id) REFERENCES gl_account (tenant_id, id),
  ADD CONSTRAINT book_entry_gl_kind_check CHECK (gl_account_id IS NULL OR kind <> 'TRANSFER');
