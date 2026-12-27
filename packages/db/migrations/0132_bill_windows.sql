-- 0132 Phase 1, work package A5 (docs/opera-gap-analysis/01-phase-1-plan.md): splitting and watching a stay's bill.
--   folio (WINDOW)      bill windows 2 to 8 of a stay, each with its own payer (the guest, another person, or a company); window 1 stays the stay's guest bill (15.02)
--   folio_route         routing: the charges of one kind (room, food, laundry ...) land on a chosen window as they are posted (15.03, 15.27)
--   fixed_charge        a charge posted every night of the stay, or once, by the night audit: parking, a cot, a daily newspaper (09.15)
--   paid_out            cash paid out of the drawer for the guest (a taxi, a purchase) and charged to the bill (15.21)
--   reservation.credit_limit_minor   how far a stay's bill may run before the desk is warned (15.28)
-- Moving a charge between windows or to another stay is a reversal and a new posting, as every correction on the ledger (15.08).

ALTER TABLE folio DROP CONSTRAINT folio_folio_type_check;
ALTER TABLE folio ADD CONSTRAINT folio_folio_type_check CHECK (folio_type IN ('GUEST','MASTER','COMPANY','HOUSE','WINDOW'));
ALTER TABLE folio
  ADD COLUMN window_no  smallint CHECK (window_no BETWEEN 2 AND 8),
  ADD COLUMN payer_name text CHECK (payer_name IS NULL OR length(btrim(payer_name)) BETWEEN 2 AND 120),
  ADD COLUMN label      text CHECK (label IS NULL OR length(btrim(label)) BETWEEN 1 AND 60);
ALTER TABLE folio ADD CONSTRAINT folio_window_has_no CHECK ((folio_type = 'WINDOW') = (window_no IS NOT NULL));
ALTER TABLE folio ADD CONSTRAINT folio_window_of_a_stay CHECK (folio_type <> 'WINDOW' OR reservation_id IS NOT NULL);
CREATE UNIQUE INDEX folio_one_window_no ON folio (tenant_id, reservation_id, window_no) WHERE folio_type = 'WINDOW' AND status <> 'VOID';

CREATE TABLE folio_route (
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id    uuid NOT NULL,
  reservation_id uuid NOT NULL,
  route_key      text NOT NULL CHECK (route_key IN ('ROOM','FNB','LAUNDRY','MINIBAR','TRANSPORT','PAID_OUT','OTHER')),
  folio_id       uuid NOT NULL,                                               -- the window the charges go to
  created_by     uuid NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, reservation_id, route_key),
  FOREIGN KEY (tenant_id, property_id, reservation_id) REFERENCES reservation (tenant_id, property_id, id),
  FOREIGN KEY (tenant_id, folio_id) REFERENCES folio (tenant_id, id)
);

CREATE TABLE fixed_charge (
  tenant_id           uuid NOT NULL REFERENCES tenant(id),
  id                  uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id         uuid NOT NULL,
  reservation_id      uuid NOT NULL,
  reservation_room_id uuid NOT NULL,
  txn_code            text NOT NULL,
  description         text NOT NULL CHECK (length(btrim(description)) BETWEEN 2 AND 120),
  amount_minor        bigint NOT NULL CHECK (amount_minor > 0),
  quantity            smallint NOT NULL DEFAULT 1 CHECK (quantity BETWEEN 1 AND 20),
  frequency           text NOT NULL CHECK (frequency IN ('NIGHTLY','ONCE')),
  start_date          date NOT NULL,
  end_date            date,                                                   -- the last night charged; none: every night to the end of the stay
  created_by          uuid NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  stopped_by          uuid,
  stopped_at          timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id, reservation_id) REFERENCES reservation (tenant_id, property_id, id),
  FOREIGN KEY (tenant_id, reservation_room_id) REFERENCES reservation_room (tenant_id, id),
  CHECK (end_date IS NULL OR end_date >= start_date),
  CHECK (frequency = 'NIGHTLY' OR end_date IS NULL),
  CHECK ((stopped_at IS NULL) = (stopped_by IS NULL))
);
CREATE INDEX fixed_charge_line_idx ON fixed_charge (tenant_id, reservation_room_id) WHERE stopped_at IS NULL;

CREATE TABLE paid_out (
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  id                 uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id        uuid NOT NULL,
  folio_id           uuid NOT NULL,
  posting_id         uuid NOT NULL,
  cashier_session_id uuid NOT NULL,
  amount_minor       bigint NOT NULL CHECK (amount_minor > 0),
  payee              text NOT NULL CHECK (length(btrim(payee)) BETWEEN 2 AND 120),
  reason             text NOT NULL CHECK (length(btrim(reason)) BETWEEN 3 AND 300),
  receipt_ref        text CHECK (receipt_ref IS NULL OR length(receipt_ref) <= 60),
  created_by         uuid NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, posting_id),
  FOREIGN KEY (tenant_id, folio_id) REFERENCES folio (tenant_id, id),
  FOREIGN KEY (tenant_id, posting_id) REFERENCES folio_posting (tenant_id, id),
  FOREIGN KEY (tenant_id, cashier_session_id) REFERENCES cashier_session (tenant_id, id)
);
CREATE INDEX paid_out_session_idx ON paid_out (tenant_id, cashier_session_id);

ALTER TABLE reservation
  ADD COLUMN credit_limit_minor  bigint CHECK (credit_limit_minor IS NULL OR credit_limit_minor >= 0),
  ADD COLUMN credit_limit_set_by uuid,
  ADD COLUMN credit_limit_set_at timestamptz;

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['folio_route','fixed_charge','paid_out'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO hos_app', t);
  END LOOP;
END $$;
GRANT DELETE ON folio_route TO hos_app;

INSERT INTO permission (key, description) VALUES
  ('folio.paid_out', 'Pay cash out of the drawer for a guest and charge it to the bill'),
  ('folio.credit_limit', 'Set how far a stay''s bill may run before the desk is warned')
ON CONFLICT (key) DO NOTHING;
