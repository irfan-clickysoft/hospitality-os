-- 0073 Finance step 12: expense requests. Someone asks to spend money before buying; a different person approves or rejects; once approved the real bill is recorded against the request.
CREATE TABLE expense_request (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  seq           integer NOT NULL CHECK (seq > 0),
  property_id   uuid NOT NULL,
  title         text NOT NULL CHECK (length(btrim(title)) BETWEEN 3 AND 160),
  reason        text NOT NULL CHECK (length(btrim(reason)) BETWEEN 3 AND 1000),
  account_code  text NOT NULL,
  supplier_id   uuid,
  amount_minor  bigint NOT NULL CHECK (amount_minor > 0),
  status        text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED','CANCELLED','BILLED')),
  requested_by  uuid NOT NULL,
  requested_at  timestamptz NOT NULL DEFAULT now(),
  decided_by    uuid,
  decided_at    timestamptz,
  decision_note text,
  bill_id       uuid,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, seq),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, supplier_id) REFERENCES supplier (tenant_id, id),
  FOREIGN KEY (tenant_id, bill_id) REFERENCES supplier_bill (tenant_id, id),
  CHECK (status NOT IN ('APPROVED','REJECTED','BILLED') OR (decided_by IS NOT NULL AND decided_at IS NOT NULL)),
  CHECK ((status = 'BILLED') = (bill_id IS NOT NULL))
);
ALTER TABLE expense_request ENABLE ROW LEVEL SECURITY; ALTER TABLE expense_request FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON expense_request USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON expense_request TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON expense_request TO hos_app;
