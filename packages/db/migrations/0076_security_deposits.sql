-- 0076 Security deposits: money a guest leaves as a guarantee (not a payment for the stay). It is held as a liability, then handed back or applied to what the guest owes.
CREATE TABLE security_deposit (
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  id                 uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id        uuid NOT NULL,
  reservation_id     uuid NOT NULL,
  seq                integer NOT NULL CHECK (seq > 0),
  currency           text NOT NULL,
  amount_minor       bigint NOT NULL CHECK (amount_minor > 0),
  method             text NOT NULL CHECK (method IN ('CASH','BANK_TRANSFER','CARD_SLIP','WALLET')),
  payment_account_id uuid,
  reference          text,
  note               text,
  cashier_session_id uuid,
  business_date      date NOT NULL,
  created_by         uuid NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, property_id, seq),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, reservation_id) REFERENCES reservation (tenant_id, id)
);
CREATE INDEX security_deposit_res_idx ON security_deposit (tenant_id, reservation_id);
-- what happened to the money afterwards: handed back, or applied to the guest's bill
CREATE TABLE security_deposit_event (
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  id                 uuid NOT NULL DEFAULT gen_random_uuid(),
  deposit_id         uuid NOT NULL,
  property_id        uuid NOT NULL,
  kind               text NOT NULL CHECK (kind IN ('REFUND','APPLY')),
  amount_minor       bigint NOT NULL CHECK (amount_minor > 0),
  method             text CHECK (method IN ('CASH','BANK_TRANSFER','CARD_SLIP','WALLET')),   -- how a refund was paid; null when applied
  payment_account_id uuid,
  reference          text,
  reason             text NOT NULL CHECK (length(btrim(reason)) BETWEEN 3 AND 300),
  folio_posting_id   uuid,
  cashier_session_id uuid,
  business_date      date NOT NULL,
  created_by         uuid NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, deposit_id) REFERENCES security_deposit (tenant_id, id),
  CHECK ((kind = 'REFUND') = (method IS NOT NULL))
);
CREATE INDEX security_deposit_event_idx ON security_deposit_event (tenant_id, deposit_id);
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['security_deposit','security_deposit_event'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
    EXECUTE format('GRANT SELECT, INSERT ON %I TO hos_app', t);
  END LOOP;
END $$;
-- the ledger needs a place for deposits held
ALTER TABLE gl_posting_map DROP CONSTRAINT gl_posting_map_key_check;
ALTER TABLE gl_posting_map ADD CONSTRAINT gl_posting_map_key_check CHECK (key ~ '^(GUEST_LEDGER|ADVANCE|SECURITY_DEPOSIT|CASH|PETTY|SHORTOVER|CARD|WALLET|BANK_TRANSFER|AR|OTA|TAX|WHT|REV:[A-Z_]+|PAYACC:[0-9a-f-]{36})$');
