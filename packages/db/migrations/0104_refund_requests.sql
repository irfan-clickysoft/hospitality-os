-- 0104 Refund and void requests. The front desk does not give money back on its own word: it asks, finance (or a manager) approves,
-- and only then is the money paid. An approved cash refund is paid out of the front desk's own drawer; an approved bank or wallet refund
-- is sent by finance, who records the reference. A void (a payment entered by mistake) is asked for the same way and made on approval.
-- A guest who leaves with a credit can check out as soon as the refund of that credit has been asked for: the bill stays open until the
-- refund is paid, then closes.
INSERT INTO permission (key, description) VALUES
 ('refund.request', 'Ask for a refund or a void of a guest payment, and pay out an approved cash refund from your drawer'),
 ('refund.approve', 'Approve or turn down refund and void requests, and record an approved bank or wallet refund as sent')
ON CONFLICT (key) DO NOTHING;

CREATE TABLE refund_request (
  tenant_id         uuid NOT NULL REFERENCES tenant(id),
  id                uuid NOT NULL DEFAULT gen_random_uuid(),
  seq               integer NOT NULL CHECK (seq > 0),                       -- RFR-0001, across the company
  property_id       uuid NOT NULL,
  folio_id          uuid NOT NULL,
  payment_id        uuid NOT NULL,                                          -- the guest's payment the money comes back from, or the one to void
  kind              text NOT NULL CHECK (kind IN ('REFUND','VOID')),
  amount_minor      bigint NOT NULL CHECK (amount_minor > 0),
  currency          char(3) NOT NULL,
  method            text CHECK (method IN ('CASH','BANK_TRANSFER','CARD_SLIP','WALLET')),   -- how a refund goes back; none for a void
  counterparty      text CHECK (counterparty IS NULL OR length(counterparty) <= 200),     -- the guest's account or wallet a non-cash refund is sent to
  reason            text NOT NULL CHECK (length(btrim(reason)) BETWEEN 3 AND 500),
  status            text NOT NULL DEFAULT 'REQUESTED' CHECK (status IN ('REQUESTED','APPROVED','REJECTED','CANCELLED','DONE')),
  requested_by      uuid NOT NULL,
  requested_at      timestamptz NOT NULL DEFAULT now(),
  decided_by        uuid,
  decided_at        timestamptz,
  decision_note     text CHECK (decision_note IS NULL OR length(decision_note) <= 500),
  done_by           uuid,
  done_at           timestamptz,
  refund_payment_id uuid,                                                   -- the refund made when it was paid
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, seq),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id, folio_id) REFERENCES folio (tenant_id, property_id, id),
  FOREIGN KEY (tenant_id, payment_id) REFERENCES payment (tenant_id, id),
  FOREIGN KEY (tenant_id, refund_payment_id) REFERENCES payment (tenant_id, id),
  CHECK ((kind = 'REFUND') = (method IS NOT NULL)),
  CHECK (status <> 'REJECTED' OR length(btrim(coalesce(decision_note, ''))) >= 3),
  CHECK ((status = 'DONE') = (done_at IS NOT NULL)),
  CHECK (kind = 'VOID' OR (status = 'DONE') = (refund_payment_id IS NOT NULL))
);
CREATE INDEX refund_request_open_idx ON refund_request (tenant_id, status, requested_at) WHERE status IN ('REQUESTED','APPROVED');
CREATE INDEX refund_request_folio_idx ON refund_request (tenant_id, folio_id);
-- one open request per payment: a second one waits until the first is approved and paid, turned down or withdrawn
CREATE UNIQUE INDEX refund_request_one_open ON refund_request (tenant_id, payment_id) WHERE status IN ('REQUESTED','APPROVED');

ALTER TABLE refund_request ENABLE ROW LEVEL SECURITY; ALTER TABLE refund_request FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON refund_request USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON refund_request TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON refund_request TO hos_app;
