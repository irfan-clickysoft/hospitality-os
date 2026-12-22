-- 0107 Online payments (first gateway: PayFast Pakistan). A deposit is asked for on a booking, the guest pays it from their private booking page, and the gateway tells us.
-- The money goes to the hotel's own merchant account. Nothing here moves money by itself: a confirmed payment is entered on the bill through the same path as every other payment.

-- The hotel's merchant account with the gateway, attached to the payment account (kind GATEWAY) its money lands in.
CREATE TABLE gateway_merchant (
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  id                 uuid NOT NULL DEFAULT gen_random_uuid(),
  payment_account_id uuid NOT NULL,
  provider           text NOT NULL CHECK (provider IN ('PAYFAST')),
  environment        text NOT NULL CHECK (environment IN ('SANDBOX','LIVE')),       -- which of the gateway's systems the keys belong to: test keys never work on a real business
  merchant_id        text NOT NULL CHECK (length(btrim(merchant_id)) BETWEEN 1 AND 80),
  secured_key_sealed text NOT NULL,                                                -- encrypted (SecretBox); never returned by the API
  status             text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','OFF')),   -- OFF: no new payments; the keys stay so a late confirmation can still be checked
  created_by         uuid NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_by         uuid,
  updated_at         timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, payment_account_id),
  FOREIGN KEY (tenant_id, payment_account_id) REFERENCES payment_account (tenant_id, id)
);

CREATE TABLE online_payment_request (
  tenant_id           uuid NOT NULL REFERENCES tenant(id),
  id                  uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id         uuid NOT NULL,
  reservation_id      uuid NOT NULL,
  gateway_merchant_id uuid NOT NULL,
  ref                 text NOT NULL UNIQUE CHECK (ref ~ '^HOS[0-9A-Z]{17}$'),        -- our order number at the gateway; unique across every business, because a confirmation names nothing else
  amount_minor        bigint NOT NULL CHECK (amount_minor > 0),
  currency            char(3) NOT NULL,
  status              text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','PAID','CANCELLED','EXPIRED')),
  expires_at          timestamptz NOT NULL,
  started_at          timestamptz,                                                  -- the guest last went to the gateway to pay
  last_checked_at     timestamptz,                                                  -- the gateway was last asked what became of it
  last_result         text CHECK (last_result IN ('PAID','FAILED','PENDING')),
  provider_ref        text,                                                         -- the gateway's own transaction number, once paid
  payment_id          uuid,                                                         -- the deposit entered on the bill
  -- money arrived that could not be entered on the bill by itself; a person has to look
  review_reason       text CHECK (review_reason IN ('WRONG_AMOUNT','WRONG_CURRENCY','PAID_TWICE','BOOKING_CLOSED','BILL_CLOSED')),
  review_detail       jsonb,
  reviewed_by         uuid,
  reviewed_at         timestamptz,
  review_note         text CHECK (review_note IS NULL OR length(review_note) <= 500),
  created_by          uuid NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  closed_by           uuid,
  closed_at           timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, reservation_id) REFERENCES reservation (tenant_id, id),
  FOREIGN KEY (tenant_id, gateway_merchant_id) REFERENCES gateway_merchant (tenant_id, id),
  FOREIGN KEY (tenant_id, payment_id) REFERENCES payment (tenant_id, id),
  CHECK ((status = 'PAID') = (payment_id IS NOT NULL)),
  CHECK (reviewed_at IS NULL OR (review_reason IS NOT NULL AND reviewed_by IS NOT NULL AND length(btrim(coalesce(review_note,''))) >= 3))
);
-- one deposit request at a time on a booking
CREATE UNIQUE INDEX online_payment_request_one_open ON online_payment_request (tenant_id, reservation_id) WHERE status = 'OPEN';
CREATE INDEX online_payment_request_reservation_idx ON online_payment_request (tenant_id, reservation_id, created_at);
CREATE INDEX online_payment_request_review_idx ON online_payment_request (tenant_id, property_id) WHERE review_reason IS NOT NULL AND reviewed_at IS NULL;
CREATE INDEX online_payment_request_started_idx ON online_payment_request (tenant_id, started_at) WHERE started_at IS NOT NULL AND status <> 'PAID';

-- What the gateway said, word for word, saved before anything is done with it. Never changed.
CREATE TABLE online_payment_event (
  tenant_id    uuid NOT NULL REFERENCES tenant(id),
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  request_id   uuid NOT NULL,
  source       text NOT NULL CHECK (source IN ('CALLBACK','STATUS_CHECK')),
  verified     boolean NOT NULL,                                                   -- whether it was proved to come from the gateway; only these can enter a payment
  state        text CHECK (state IN ('PAID','FAILED','PENDING')),
  provider_ref text,
  amount_minor bigint,
  currency     text,
  payload      jsonb NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, request_id) REFERENCES online_payment_request (tenant_id, id),
  CHECK (verified OR state IS NULL)
);
CREATE INDEX online_payment_event_request_idx ON online_payment_event (tenant_id, request_id, received_at);
CREATE TRIGGER online_payment_event_append_only BEFORE UPDATE OR DELETE ON online_payment_event FOR EACH ROW EXECUTE FUNCTION prevent_mutation();
CREATE TRIGGER online_payment_event_no_truncate BEFORE TRUNCATE ON online_payment_event FOR EACH STATEMENT EXECUTE FUNCTION prevent_mutation();

ALTER TABLE gateway_merchant ENABLE ROW LEVEL SECURITY; ALTER TABLE gateway_merchant FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON gateway_merchant USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
ALTER TABLE online_payment_request ENABLE ROW LEVEL SECURITY; ALTER TABLE online_payment_request FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON online_payment_request USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
ALTER TABLE online_payment_event ENABLE ROW LEVEL SECURITY; ALTER TABLE online_payment_event FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON online_payment_event USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON gateway_merchant, online_payment_request, online_payment_event TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON gateway_merchant, online_payment_request TO hos_app;
GRANT SELECT, INSERT ON online_payment_event TO hos_app;
