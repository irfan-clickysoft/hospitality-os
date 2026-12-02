-- 0081 OTA statements: a payout statement or commission invoice from an OTA, matched row by row to bookings and to the commission already worked out, then settled.
CREATE TABLE ota_statement (
  tenant_id        uuid NOT NULL REFERENCES tenant(id),
  id               uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id      uuid NOT NULL,
  source           text NOT NULL,
  reference        text NOT NULL CHECK (length(btrim(reference)) BETWEEN 2 AND 80),
  statement_date   date NOT NULL,
  how              text CHECK (how IN ('PAID','DEDUCTED')),
  settlement_id    uuid,
  rows_total       integer NOT NULL,
  rows_settled     integer NOT NULL,
  statement_minor  bigint NOT NULL,                 -- the commission the statement shows for the rows that were settled
  accrued_minor    bigint NOT NULL,                 -- what had been accrued for those same stays
  created_by       uuid NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, property_id, source, reference),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, settlement_id) REFERENCES commission_settlement (tenant_id, id)
);
CREATE TABLE ota_statement_line (
  tenant_id        uuid NOT NULL REFERENCES tenant(id),
  statement_id     uuid NOT NULL,
  row_no           integer NOT NULL,
  booking_ref      text NOT NULL,
  guest            text,
  gross_minor      bigint,
  commission_minor bigint,
  net_minor        bigint,
  reservation_id   uuid,
  accrued_minor    bigint,
  status           text NOT NULL,                   -- what the match found
  outcome          text NOT NULL CHECK (outcome IN ('SETTLED','ADJUSTED_AND_SETTLED','LEFT')),
  PRIMARY KEY (tenant_id, statement_id, row_no),
  FOREIGN KEY (tenant_id, statement_id) REFERENCES ota_statement (tenant_id, id)
);
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['ota_statement','ota_statement_line'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
    EXECUTE format('GRANT SELECT, INSERT ON %I TO hos_app', t);
  END LOOP;
END $$;
