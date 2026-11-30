-- 0077 OTA and agent commission: a rate (with the date it starts and how it is settled) per booking source, an accrual for every completed stay, and the settlements that clear them.
CREATE TABLE commission_rate (
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  property_id    uuid NOT NULL,
  source         text NOT NULL,
  effective_from date NOT NULL,                     -- applies to stays arriving on or after this date, until the next row
  pct            numeric(5,2) NOT NULL CHECK (pct >= 0 AND pct <= 100),
  settlement     text NOT NULL CHECK (settlement IN ('WE_PAY','THEY_DEDUCT')),   -- we pay the OTA/agent (invoice, card, later) | they keep it out of what they pay us
  base           text NOT NULL DEFAULT 'ROOM' CHECK (base IN ('ROOM','ROOM_EXTRAS')),   -- before tax either way
  created_by     uuid,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, property_id, source, effective_from),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id)
);
CREATE TABLE commission_settlement (
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  id                 uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id        uuid NOT NULL,
  how                text NOT NULL CHECK (how IN ('PAID','DEDUCTED')),   -- money went out | the OTA kept it out of its payment to us
  accrued_minor      bigint NOT NULL CHECK (accrued_minor > 0),
  actual_minor       bigint NOT NULL CHECK (actual_minor >= 0),          -- what was really paid (the OTA's invoice); equals accrued when deducted
  method             text CHECK (method IN ('CASH','BANK_TRANSFER','CARD_SLIP','WALLET')),
  payment_account_id uuid,
  reference          text,
  settled_on         date NOT NULL,
  created_by         uuid NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  CHECK ((how = 'PAID') = (method IS NOT NULL)),
  CHECK (how = 'PAID' OR actual_minor = accrued_minor)
);
CREATE TABLE commission_accrual (
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  id                 uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id        uuid NOT NULL,
  reservation_id     uuid NOT NULL,
  reservation_room_id uuid NOT NULL,
  source             text NOT NULL,
  settlement         text NOT NULL CHECK (settlement IN ('WE_PAY','THEY_DEDUCT')),
  base_minor         bigint NOT NULL CHECK (base_minor >= 0),
  pct                numeric(5,2) NOT NULL,
  amount_minor       bigint NOT NULL CHECK (amount_minor > 0),
  arrival            date NOT NULL,
  checkout_date      date NOT NULL,
  accrued_on         date NOT NULL,
  status             text NOT NULL DEFAULT 'ACCRUED' CHECK (status IN ('ACCRUED','SETTLED')),
  adjusted_reason    text,
  settlement_id      uuid,
  created_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, reservation_room_id),             -- one accrual per stay line, ever
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, settlement_id) REFERENCES commission_settlement (tenant_id, id),
  CHECK ((status = 'SETTLED') = (settlement_id IS NOT NULL))
);
CREATE INDEX commission_accrual_idx ON commission_accrual (tenant_id, property_id, status, checkout_date);
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['commission_rate','commission_settlement','commission_accrual'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON commission_rate TO hos_app;
GRANT SELECT, INSERT ON commission_settlement TO hos_app;
GRANT SELECT, INSERT, UPDATE ON commission_accrual TO hos_app;
ALTER TABLE gl_posting_map DROP CONSTRAINT gl_posting_map_key_check;
ALTER TABLE gl_posting_map ADD CONSTRAINT gl_posting_map_key_check CHECK (key ~ '^(GUEST_LEDGER|ADVANCE|SECURITY_DEPOSIT|COMMISSION_EXPENSE|COMMISSION_PAYABLE|CASH|PETTY|SHORTOVER|CARD|WALLET|BANK_TRANSFER|AR|OTA|TAX|WHT|REV:[A-Z_]+|PAYACC:[0-9a-f-]{36})$');
