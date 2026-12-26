-- 0124 Card settlements. A card machine, the online gateway (PayFast) or a wallet account takes the guest's money at once, but the bank pays it
-- into a hotel bank account a few days later, as one sum for many payments, less its fee. Finance records that deposit against the payments it
-- covers: the card account is cleared, the bank receives what actually arrived, and the difference is the fee. What the bank or gateway is
-- supposed to keep is set per account (a percentage and an amount per payment, one for cards and one for wallets and bank accounts), so a
-- deposit that is short of what was agreed is shown.

-- What the bank or gateway keeps of each payment into one account. CARD: credit and debit cards (and OTA virtual cards charged on the machine).
-- WALLET: everything else the account takes (JazzCash, Easypaisa, a bank account or Raast through the gateway). Both include any tax charged on the fee.
CREATE TABLE payment_account_fee (
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  payment_account_id uuid NOT NULL,
  way                text NOT NULL CHECK (way IN ('CARD','WALLET')),
  pct                numeric(6,3) NOT NULL CHECK (pct >= 0 AND pct < 100),
  fixed_minor        bigint NOT NULL DEFAULT 0 CHECK (fixed_minor >= 0),       -- a fixed amount per payment, on top of the percentage
  updated_by         uuid NOT NULL,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, payment_account_id, way),
  FOREIGN KEY (tenant_id, payment_account_id) REFERENCES payment_account (tenant_id, id)
);

-- One deposit by the bank (or PayFast) of money a card, gateway or wallet account took.
CREATE TABLE card_settlement (
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  id                 uuid NOT NULL DEFAULT gen_random_uuid(),
  seq                integer NOT NULL CHECK (seq > 0),                         -- CS-0001
  from_account_id    uuid NOT NULL,                                            -- the card machine, gateway or wallet account
  bank_account_id    uuid NOT NULL,                                            -- the bank account the money arrived in
  settled_on         date NOT NULL,                                            -- the day it arrived
  currency           char(3) NOT NULL,
  gross_minor        bigint NOT NULL CHECK (gross_minor > 0),                  -- the payments it covers, less refunds among them
  net_minor          bigint NOT NULL CHECK (net_minor > 0),                    -- what arrived
  fee_minor          bigint NOT NULL CHECK (fee_minor >= 0),                   -- what the bank or gateway kept
  expected_fee_minor bigint CHECK (expected_fee_minor IS NULL OR expected_fee_minor >= 0),   -- what it should have kept at the account's rates; null when no rate was set
  lines              integer NOT NULL CHECK (lines > 0),
  reference          text CHECK (reference IS NULL OR length(reference) <= 80),             -- the bank statement's reference, or the gateway's payout number
  note               text CHECK (note IS NULL OR length(note) <= 300),
  created_by         uuid NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  undone_by          uuid,
  undone_at          timestamptz,
  undo_reason        text,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, seq),
  FOREIGN KEY (tenant_id, from_account_id) REFERENCES payment_account (tenant_id, id),
  FOREIGN KEY (tenant_id, bank_account_id) REFERENCES payment_account (tenant_id, id),
  CHECK (from_account_id <> bank_account_id),
  CHECK (gross_minor = net_minor + fee_minor),
  CHECK ((undone_at IS NULL) = (undone_by IS NULL)),
  CHECK (undone_at IS NULL OR length(btrim(coalesce(undo_reason, ''))) >= 3)
);
CREATE INDEX card_settlement_from_idx ON card_settlement (tenant_id, from_account_id, settled_on);
CREATE INDEX card_settlement_bank_idx ON card_settlement (tenant_id, bank_account_id, settled_on);

-- The deposit split by branch, as the ledger has it: each branch's payments, its share of the fee (by its share of the money) and what that leaves.
-- No branch: company receipts, which belong to head office.
CREATE TABLE card_settlement_share (
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  id                 uuid NOT NULL DEFAULT gen_random_uuid(),
  settlement_id      uuid NOT NULL,
  property_id        uuid,
  gross_minor        bigint NOT NULL,
  fee_minor          bigint NOT NULL CHECK (fee_minor >= 0),
  net_minor          bigint NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, settlement_id) REFERENCES card_settlement (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  CHECK (gross_minor = net_minor + fee_minor)
);
CREATE UNIQUE INDEX card_settlement_share_uq ON card_settlement_share (tenant_id, settlement_id, coalesce(property_id, '00000000-0000-0000-0000-000000000000'::uuid));

-- Each payment (or refund) a deposit covers. A line is in one standing settlement at most; undoing the settlement frees its lines.
CREATE TABLE card_settlement_item (
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  settlement_id      uuid NOT NULL,
  source             text NOT NULL CHECK (source IN ('PAYMENT','DEPOSIT','DEPOSIT_REFUND','COMPANY','OTA')),
  source_id          uuid NOT NULL,
  property_id        uuid,
  business_date      date NOT NULL,
  method             text,                                                     -- how the guest paid (none for an OTA payout): decides the fee rate and the ledger account it was taken into
  amount_minor       bigint NOT NULL CHECK (amount_minor <> 0),               -- money in; a refund is below zero
  live               boolean NOT NULL DEFAULT true,
  PRIMARY KEY (tenant_id, settlement_id, source, source_id),
  FOREIGN KEY (tenant_id, settlement_id) REFERENCES card_settlement (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id)
);
CREATE UNIQUE INDEX card_settlement_item_live_uq ON card_settlement_item (tenant_id, source, source_id) WHERE live;

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['payment_account_fee','card_settlement','card_settlement_share','card_settlement_item'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO hos_app', t);
  END LOOP;
END $$;
GRANT DELETE ON payment_account_fee TO hos_app;              -- a rate taken away

-- where the fee goes in the ledger (Bank & Payment Gateway Charges by default)
ALTER TABLE gl_posting_map DROP CONSTRAINT gl_posting_map_key_check;
ALTER TABLE gl_posting_map ADD CONSTRAINT gl_posting_map_key_check CHECK (key ~ '^(GUEST_LEDGER|ADVANCE|SECURITY_DEPOSIT|COMMISSION_EXPENSE|COMMISSION_PAYABLE|CARD_FEE|CASH|PETTY|SHORTOVER|CARD|WALLET|BANK_TRANSFER|AR|OTA|TAX|WHT|REV:[A-Z_]+|PAYACC:[0-9a-f-]{36})$');
