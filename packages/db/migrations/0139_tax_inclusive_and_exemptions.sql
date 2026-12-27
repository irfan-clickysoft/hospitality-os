-- Phase 2, work package D1, slice 4: tax calculation (15.25). A rate plan can be priced with tax included: quotes turn each night's price into the amount
-- before tax that, with its tax, comes back to the price, so the ledger keeps posting an amount before tax with its tax beside it. And a guest's tax
-- exemption certificate, recorded on the booking, stops the taxes it covers from being charged on the days it is valid; it is printed on the bill.

ALTER TABLE rate_plan ADD COLUMN prices_include_tax boolean NOT NULL DEFAULT false;

CREATE TABLE tax_exemption (
  tenant_id        uuid NOT NULL REFERENCES tenant(id),
  id               uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id      uuid NOT NULL,
  reservation_id   uuid NOT NULL,
  certificate_no   text NOT NULL CHECK (length(certificate_no) BETWEEN 2 AND 60),
  issued_by        text NOT NULL CHECK (length(issued_by) BETWEEN 2 AND 120),
  covers           text[] NOT NULL DEFAULT '{}' CHECK (cardinality(covers) <= 20),      -- tax codes it covers; empty means every tax
  valid_from       date NOT NULL,
  valid_to         date NOT NULL,
  note             text CHECK (note IS NULL OR length(note) <= 300),
  recorded_by      uuid NOT NULL,
  recorded_at      timestamptz NOT NULL DEFAULT now(),
  removed_by       uuid,
  removed_at       timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id, reservation_id) REFERENCES reservation (tenant_id, property_id, id),
  CHECK (valid_to >= valid_from),
  CHECK ((removed_at IS NULL) = (removed_by IS NULL))
);
CREATE INDEX tax_exemption_booking ON tax_exemption (tenant_id, reservation_id) WHERE removed_at IS NULL;

ALTER TABLE tax_exemption ENABLE ROW LEVEL SECURITY;
ALTER TABLE tax_exemption FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tax_exemption USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON tax_exemption TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON tax_exemption TO hos_app;
