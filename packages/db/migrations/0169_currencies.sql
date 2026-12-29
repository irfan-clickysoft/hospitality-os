-- 0169 Phase 2 D6 slice 2: the currencies a branch accepts, a daily exchange rate for each, and prices shown in the guest's currency.
-- The bill, the ledger and every amount stored stay in the branch's own currency (property.currency). A foreign currency is only shown, at the day's
-- rate: on a quote, on a quotation and on a booking, which keep the rate the guest was told.
-- A rate belongs to a business date. Setting it again on the same day adds a row with a reason and the latest counts, so the rate a guest was shown
-- can always be traced. Rates are never changed or removed.

CREATE TABLE property_currency (
  tenant_id    uuid NOT NULL REFERENCES tenant(id),
  property_id  uuid NOT NULL,
  currency     char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  rate_source  text NOT NULL CHECK (length(rate_source) BETWEEN 2 AND 120),       -- where each day's rate comes from, e.g. "State Bank of Pakistan, interbank selling"
  status       text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','OFF')),
  created_by   uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_by   uuid NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  version      integer NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, property_id, currency),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES staff_user (tenant_id, id),
  FOREIGN KEY (tenant_id, updated_by) REFERENCES staff_user (tenant_id, id)
);

ALTER TABLE property_currency ENABLE ROW LEVEL SECURITY;
ALTER TABLE property_currency FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON property_currency USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON property_currency TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON property_currency TO hos_app;

CREATE TABLE exchange_rate (
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id    uuid NOT NULL,
  currency       char(3) NOT NULL,
  business_date  date NOT NULL,
  rate           numeric(15,6) NOT NULL CHECK (rate > 0),                          -- units of the branch's currency that one unit of `currency` buys
  source         text NOT NULL CHECK (length(source) BETWEEN 2 AND 120),           -- the currency's rate source when the rate was set
  reason         text CHECK (reason IS NULL OR length(reason) BETWEEN 3 AND 300),  -- why the day's rate was set again
  set_by         uuid NOT NULL,
  set_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id, currency) REFERENCES property_currency (tenant_id, property_id, currency),
  FOREIGN KEY (tenant_id, set_by) REFERENCES staff_user (tenant_id, id)
);
CREATE INDEX exchange_rate_day ON exchange_rate (tenant_id, property_id, currency, business_date, set_at DESC);

ALTER TABLE exchange_rate ENABLE ROW LEVEL SECURITY;
ALTER TABLE exchange_rate FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON exchange_rate USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON exchange_rate TO hos_admin;
GRANT SELECT, INSERT ON exchange_rate TO hos_app;                                -- never changed or removed

-- the rate the guest was shown: a booking's total and a quotation's are shown in that currency at that rate
ALTER TABLE reservation ADD COLUMN guest_fx_rate_id uuid;
ALTER TABLE reservation ADD CONSTRAINT reservation_guest_fx_fk FOREIGN KEY (tenant_id, guest_fx_rate_id) REFERENCES exchange_rate (tenant_id, id);
ALTER TABLE quotation ADD COLUMN fx_rate_id uuid;
ALTER TABLE quotation ADD CONSTRAINT quotation_fx_fk FOREIGN KEY (tenant_id, fx_rate_id) REFERENCES exchange_rate (tenant_id, id);

INSERT INTO permission (key, description) VALUES
  ('fx.rate_set', 'Set the day''s exchange rate for each foreign currency a branch accepts (prices are shown to guests at that rate)')
ON CONFLICT (key) DO NOTHING;
