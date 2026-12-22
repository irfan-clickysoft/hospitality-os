-- 0099 Bank Book and Cash Book: the money in and out of each hotel account and each branch's cash, kept the way the hotel keeps it in Excel.
-- The receipts come from what the desk already records (guest payments once verified, company receipts, security deposits, OTA payouts, cash
-- handed to head office). Expenses, other receipts and moves between bank and cash are entered straight into the book, with their bills.
-- Each book has one opening balance and starts on its date: nothing before it is counted.
INSERT INTO permission (key, description) VALUES
 ('books.view',   'See the Bank Book, Cash Book and Petty Cash report'),
 ('books.record', 'Record expenses, other receipts and moves between bank and cash in the Bank Book and Cash Book, and set their opening balances')
ON CONFLICT (key) DO NOTHING;

CREATE TABLE book_opening (
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  id                 uuid NOT NULL DEFAULT gen_random_uuid(),
  book               text NOT NULL CHECK (book IN ('BANK','CASH')),
  payment_account_id uuid,                                   -- the hotel account, for the Bank Book
  property_id        uuid,                                   -- the branch, for the Cash Book
  as_of              date NOT NULL,                          -- the book starts on this day with this balance
  amount_minor       bigint NOT NULL,                        -- may be below zero: an overdrawn account
  currency           char(3) NOT NULL,
  set_by             uuid NOT NULL,
  set_at             timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, payment_account_id) REFERENCES payment_account (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  CHECK ((book = 'BANK' AND payment_account_id IS NOT NULL AND property_id IS NULL) OR (book = 'CASH' AND property_id IS NOT NULL AND payment_account_id IS NULL))
);
CREATE UNIQUE INDEX book_opening_bank_uq ON book_opening (tenant_id, payment_account_id) WHERE book = 'BANK';
CREATE UNIQUE INDEX book_opening_cash_uq ON book_opening (tenant_id, property_id) WHERE book = 'CASH';

CREATE TABLE book_entry (
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  id                 uuid NOT NULL DEFAULT gen_random_uuid(),
  seq                integer NOT NULL CHECK (seq > 0),       -- numbered per book: BB-12 in the Bank Book, CB-12 in the Cash Book, PC-12 in petty cash
  book               text NOT NULL CHECK (book IN ('BANK','CASH','PETTY')),
  payment_account_id uuid,                                   -- the hotel account, for the Bank Book
  property_id        uuid,                                   -- the branch the money is for; none in the Bank Book means head office
  direction          text NOT NULL CHECK (direction IN ('IN','OUT')),
  kind               text NOT NULL CHECK (kind IN ('EXPENSE','RECEIPT','TRANSFER')),
  entry_date         date NOT NULL,
  amount_minor       bigint NOT NULL CHECK (amount_minor > 0),
  currency           char(3) NOT NULL,
  party              text NOT NULL CHECK (length(btrim(party)) BETWEEN 2 AND 120),        -- paid to, or received from
  category           text CHECK (category IS NULL OR length(btrim(category)) BETWEEN 2 AND 60),
  purpose            text NOT NULL CHECK (length(btrim(purpose)) BETWEEN 3 AND 300),
  reference          text CHECK (reference IS NULL OR length(reference) <= 80),          -- cheque number, transaction id, bill number
  transfer_id        uuid,                                   -- the two halves of a move between books share it
  created_by         uuid NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  voided_by          uuid,
  voided_at          timestamptz,
  void_reason        text,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, book, seq),
  FOREIGN KEY (tenant_id, payment_account_id) REFERENCES payment_account (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  CHECK ((book = 'BANK') = (payment_account_id IS NOT NULL)),
  CHECK (book = 'BANK' OR property_id IS NOT NULL),
  CHECK ((kind = 'TRANSFER') = (transfer_id IS NOT NULL)),
  CHECK (kind <> 'EXPENSE' OR direction = 'OUT'),
  CHECK ((voided_at IS NULL) = (voided_by IS NULL)),
  CHECK (voided_at IS NULL OR length(btrim(coalesce(void_reason, ''))) >= 3)
);
CREATE INDEX book_entry_bank_idx ON book_entry (tenant_id, payment_account_id, entry_date) WHERE book = 'BANK';
CREATE INDEX book_entry_branch_idx ON book_entry (tenant_id, book, property_id, entry_date);
CREATE INDEX book_entry_transfer_idx ON book_entry (tenant_id, transfer_id) WHERE transfer_id IS NOT NULL;

-- the bills kept with a book entry
ALTER TABLE finance_attachment DROP CONSTRAINT finance_attachment_owner_type_check;
ALTER TABLE finance_attachment ADD CONSTRAINT finance_attachment_owner_type_check CHECK (owner_type IN ('VOUCHER','REQUEST','BOOK_ENTRY'));

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['book_opening','book_entry'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO hos_app', t);
  END LOOP;
END $$;
