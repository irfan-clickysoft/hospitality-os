-- Phase 2, work package D2, slice 3: account adjustments (16.12). A receivable is reduced by a write-off (the company will not pay it: a bad debt) or by
-- a credit note (the hotel gives part of it back: a complaint, a rate agreed late), always with a reason. Up to a set amount the person asking applies
-- it; above it a second person approves. Billings stay as they were billed (ar_item is append-only): an applied adjustment is written once to
-- ar_item_adjust, in the same transaction, and what a billing has open is its amount less money applied less those. It is posted to the ledger.
-- A credit note has a number per branch and takes back its share of the tax on the bill.

CREATE TABLE ar_adjustment (
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id    uuid NOT NULL,
  company_id     uuid NOT NULL,
  item_id        uuid NOT NULL,
  kind           text NOT NULL CHECK (kind IN ('WRITE_OFF', 'CREDIT_NOTE')),
  amount_minor   bigint NOT NULL CHECK (amount_minor > 0),
  tax_minor      bigint NOT NULL DEFAULT 0 CHECK (tax_minor >= 0),
  currency       char(3) NOT NULL,
  reason         text NOT NULL CHECK (length(reason) BETWEEN 3 AND 300),
  doc_no         text,
  status         text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPLIED', 'REJECTED')),
  requested_by   uuid NOT NULL,
  requested_at   timestamptz NOT NULL DEFAULT now(),
  decided_by     uuid,
  decided_at     timestamptz,
  decision_note  text CHECK (decision_note IS NULL OR length(decision_note) <= 300),
  applied_on     date,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES ar_item (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES company (tenant_id, id),
  CHECK (tax_minor <= amount_minor),
  CHECK ((status = 'APPLIED') = (applied_on IS NOT NULL)),
  CHECK (status = 'PENDING' OR decided_at IS NOT NULL),
  CHECK (kind = 'CREDIT_NOTE' OR doc_no IS NULL)
);
CREATE UNIQUE INDEX ar_adjustment_doc_uq ON ar_adjustment (tenant_id, doc_no) WHERE doc_no IS NOT NULL;
CREATE INDEX ar_adjustment_item ON ar_adjustment (tenant_id, item_id);
CREATE INDEX ar_adjustment_company ON ar_adjustment (tenant_id, company_id, requested_at);
CREATE INDEX ar_adjustment_pending ON ar_adjustment (tenant_id) WHERE status = 'PENDING';
ALTER TABLE ar_adjustment ENABLE ROW LEVEL SECURITY;
ALTER TABLE ar_adjustment FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ar_adjustment USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON ar_adjustment TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON ar_adjustment TO hos_app;

-- What an applied adjustment took off its billing: written once, never changed (like a receipt's allocation).
CREATE TABLE ar_item_adjust (
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  adjustment_id  uuid NOT NULL,
  item_id        uuid NOT NULL,
  amount_minor   bigint NOT NULL CHECK (amount_minor > 0),
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, adjustment_id),
  FOREIGN KEY (tenant_id, adjustment_id) REFERENCES ar_adjustment (tenant_id, id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES ar_item (tenant_id, id)
);
CREATE INDEX ar_item_adjust_item ON ar_item_adjust (tenant_id, item_id);
CREATE TRIGGER ar_item_adjust_append_only BEFORE UPDATE OR DELETE ON ar_item_adjust FOR EACH ROW EXECUTE FUNCTION prevent_mutation();
CREATE TRIGGER ar_item_adjust_no_truncate BEFORE TRUNCATE ON ar_item_adjust FOR EACH STATEMENT EXECUTE FUNCTION prevent_mutation();
ALTER TABLE ar_item_adjust ENABLE ROW LEVEL SECURITY;
ALTER TABLE ar_item_adjust FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ar_item_adjust USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON ar_item_adjust TO hos_admin;
GRANT SELECT, INSERT ON ar_item_adjust TO hos_app;

-- The business's receivables policy: how much one person may write off or credit alone (in the smallest unit of the currency).
CREATE TABLE ar_policy (
  tenant_id                 uuid PRIMARY KEY REFERENCES tenant(id),
  adjust_alone_up_to_minor  bigint NOT NULL DEFAULT 500000 CHECK (adjust_alone_up_to_minor >= 0),
  updated_by                uuid,
  updated_at                timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE ar_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE ar_policy FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ar_policy USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON ar_policy TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON ar_policy TO hos_app;

-- Where adjustments are posted: bad debts (an expense) and credit notes (counted against revenue). Made the first time they are needed.
ALTER TABLE gl_posting_map DROP CONSTRAINT gl_posting_map_key_check;
ALTER TABLE gl_posting_map ADD CONSTRAINT gl_posting_map_key_check CHECK (key ~ '^(GUEST_LEDGER|ADVANCE|DUE_FROM|DUE_TO|SECURITY_DEPOSIT|COMMISSION_EXPENSE|COMMISSION_PAYABLE|CARD_FEE|CASH|PETTY|SHORTOVER|CARD|WALLET|BANK_TRANSFER|AR|BAD_DEBT|CREDIT_NOTE|OTA|TAX|WHT|REV:[A-Z_]+|PAYACC:[0-9a-f-]{36})$');
