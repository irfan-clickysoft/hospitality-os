-- 0156 Phase 2 D6 slice 3: foreign cash at the cashier.
-- A guest can pay cash in a foreign currency the branch takes. The bill, the ledger and the payment's amount stay in the branch's own currency, at the
-- day's rate; the payment also keeps what was handed over, the rate it was taken at and any change given back in the branch's own currency
-- (USD 100 for a bill of PKR 27,500 at 280: PKR 500 back, PKR 27,500 paid), and those never change.
-- The cashier can buy foreign cash for the branch's own currency (a guest changing dollars for rupees): each exchange is kept, with the rate, and is
-- never changed; one made by mistake is cancelled with a reason while the drawer is open, and the cancellation is kept too.
-- A drawer holds each currency apart: at close the cashier counts each one, and each has its own expected amount and difference.

ALTER TABLE payment ADD COLUMN tendered_currency char(3);
ALTER TABLE payment ADD COLUMN tendered_minor bigint;
ALTER TABLE payment ADD COLUMN fx_rate_id uuid;
ALTER TABLE payment ADD COLUMN fx_rate numeric(15,6);                                -- the rate itself, as it was when the cash was taken
ALTER TABLE payment ADD COLUMN change_minor bigint;                                  -- given back from the drawer in the branch's own currency
ALTER TABLE payment ADD CONSTRAINT payment_fx_fk FOREIGN KEY (tenant_id, fx_rate_id) REFERENCES exchange_rate (tenant_id, id);
ALTER TABLE payment ADD CONSTRAINT payment_tendered_check CHECK (
  (tendered_currency IS NULL AND tendered_minor IS NULL AND fx_rate_id IS NULL AND fx_rate IS NULL AND change_minor IS NULL)
  OR (tendered_currency ~ '^[A-Z]{3}$' AND tendered_currency <> currency AND tendered_minor > 0 AND fx_rate_id IS NOT NULL AND fx_rate > 0 AND change_minor >= 0
      AND method = 'CASH' AND kind <> 'REFUND'));
CREATE FUNCTION payment_tendered_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.tendered_currency IS DISTINCT FROM OLD.tendered_currency OR NEW.tendered_minor IS DISTINCT FROM OLD.tendered_minor OR NEW.fx_rate_id IS DISTINCT FROM OLD.fx_rate_id
     OR NEW.fx_rate IS DISTINCT FROM OLD.fx_rate OR NEW.change_minor IS DISTINCT FROM OLD.change_minor THEN
    RAISE EXCEPTION 'what a guest handed over in a foreign currency, and its rate, are never changed' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payment_tendered_fixed BEFORE UPDATE ON payment FOR EACH ROW EXECUTE FUNCTION payment_tendered_fixed();

CREATE TABLE currency_exchange (
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  id                 uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id        uuid NOT NULL,
  cashier_session_id uuid NOT NULL,
  slip_no            text NOT NULL,                                                  -- EXC-<branch>-<yy>-<n>, the number the guest is given
  currency           char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  foreign_minor      bigint NOT NULL CHECK (foreign_minor > 0),                       -- taken into the drawer
  base_minor         bigint NOT NULL CHECK (base_minor > 0),                          -- paid out of the drawer, in the branch's own currency
  fx_rate_id         uuid NOT NULL,
  fx_rate            numeric(15,6) NOT NULL CHECK (fx_rate > 0),
  customer           text NOT NULL CHECK (length(customer) BETWEEN 2 AND 120),        -- whose money was changed
  reservation_id     uuid,
  business_date      date NOT NULL,
  created_by         uuid NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, property_id, slip_no),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, cashier_session_id) REFERENCES cashier_session (tenant_id, id),
  FOREIGN KEY (tenant_id, fx_rate_id) REFERENCES exchange_rate (tenant_id, id),
  FOREIGN KEY (tenant_id, reservation_id) REFERENCES reservation (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES staff_user (tenant_id, id)
);
CREATE INDEX currency_exchange_session ON currency_exchange (tenant_id, cashier_session_id);

CREATE TABLE currency_exchange_cancel (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  exchange_id   uuid NOT NULL,
  reason        text NOT NULL CHECK (length(reason) BETWEEN 3 AND 300),
  cancelled_by  uuid NOT NULL,
  cancelled_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, exchange_id),
  FOREIGN KEY (tenant_id, exchange_id) REFERENCES currency_exchange (tenant_id, id),
  FOREIGN KEY (tenant_id, cancelled_by) REFERENCES staff_user (tenant_id, id)
);

CREATE TRIGGER currency_exchange_append_only BEFORE UPDATE OR DELETE ON currency_exchange FOR EACH ROW EXECUTE FUNCTION prevent_mutation();
CREATE TRIGGER currency_exchange_no_truncate BEFORE TRUNCATE ON currency_exchange FOR EACH STATEMENT EXECUTE FUNCTION prevent_mutation();
CREATE TRIGGER currency_exchange_cancel_append_only BEFORE UPDATE OR DELETE ON currency_exchange_cancel FOR EACH ROW EXECUTE FUNCTION prevent_mutation();
CREATE TRIGGER currency_exchange_cancel_no_truncate BEFORE TRUNCATE ON currency_exchange_cancel FOR EACH STATEMENT EXECUTE FUNCTION prevent_mutation();

-- each foreign currency counted when a drawer is closed (the branch's own currency stays on cashier_session)
CREATE TABLE cashier_session_count (
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  cashier_session_id uuid NOT NULL,
  currency           char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  expected_minor     bigint NOT NULL,
  counted_minor      bigint NOT NULL CHECK (counted_minor >= 0),
  variance_minor     bigint NOT NULL,
  PRIMARY KEY (tenant_id, cashier_session_id, currency),
  FOREIGN KEY (tenant_id, cashier_session_id) REFERENCES cashier_session (tenant_id, id)
);

ALTER TABLE currency_exchange ENABLE ROW LEVEL SECURITY;
ALTER TABLE currency_exchange FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON currency_exchange USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
ALTER TABLE currency_exchange_cancel ENABLE ROW LEVEL SECURITY;
ALTER TABLE currency_exchange_cancel FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON currency_exchange_cancel USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
ALTER TABLE cashier_session_count ENABLE ROW LEVEL SECURITY;
ALTER TABLE cashier_session_count FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON cashier_session_count USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());

GRANT ALL ON currency_exchange, currency_exchange_cancel, cashier_session_count TO hos_admin;
GRANT SELECT, INSERT ON currency_exchange, currency_exchange_cancel TO hos_app;         -- never changed or removed
GRANT SELECT, INSERT, UPDATE ON cashier_session_count TO hos_app;                     -- updated only when cash in it is cancelled after the close
