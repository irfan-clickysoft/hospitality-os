-- 0136 Wrong lines on a guest's bill. Someone at the desk who types 5,000 for 500 cannot take the line off: that needs a manager or finance.
-- Until now they could only go and find one. Now the desk says what is wrong (take the line off, or what the right amount is) and why; whoever
-- approves refunds and cancelled payments approves it, and only then does the bill change. Nothing is edited: the wrong line is reversed with its tax
-- and discounts and stays on the bill struck through, and a line for the right amount is added.
-- No new rights: asking goes with adding charges (folio.post), approving with refund.approve.
CREATE TABLE bill_correction (
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  seq            integer NOT NULL CHECK (seq > 0),                          -- BCR-0001, across the company
  property_id    uuid NOT NULL,
  folio_id       uuid NOT NULL,
  posting_id     uuid NOT NULL,                                             -- the wrong line
  right_minor    bigint CHECK (right_minor > 0),                            -- the right amount before tax; none = the line should not be on the bill at all
  reason         text NOT NULL CHECK (length(btrim(reason)) BETWEEN 3 AND 300),
  status         text NOT NULL DEFAULT 'REQUESTED' CHECK (status IN ('REQUESTED','DONE','REJECTED','CANCELLED')),
  requested_by   uuid NOT NULL,
  requested_at   timestamptz NOT NULL DEFAULT now(),
  decided_by     uuid,
  decided_at     timestamptz,
  decision_note  text CHECK (decision_note IS NULL OR length(decision_note) <= 500),
  new_posting_id uuid,                                                      -- the line for the right amount
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, seq),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id, folio_id) REFERENCES folio (tenant_id, property_id, id),
  FOREIGN KEY (tenant_id, posting_id) REFERENCES folio_posting (tenant_id, id),
  FOREIGN KEY (tenant_id, new_posting_id) REFERENCES folio_posting (tenant_id, id),
  CHECK ((status = 'REQUESTED') = (decided_at IS NULL)),
  CHECK (status <> 'REJECTED' OR length(btrim(coalesce(decision_note, ''))) >= 3),
  CHECK (new_posting_id IS NULL OR status = 'DONE')
);
CREATE INDEX bill_correction_open_idx ON bill_correction (tenant_id, requested_at) WHERE status = 'REQUESTED';
CREATE INDEX bill_correction_folio_idx ON bill_correction (tenant_id, folio_id);
-- one open request per line
CREATE UNIQUE INDEX bill_correction_one_open ON bill_correction (tenant_id, posting_id) WHERE status = 'REQUESTED';

ALTER TABLE bill_correction ENABLE ROW LEVEL SECURITY; ALTER TABLE bill_correction FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON bill_correction USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON bill_correction TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON bill_correction TO hos_app;
