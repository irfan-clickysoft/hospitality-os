-- Asking for an unpaid deposit without anyone at the desk doing it, and one reminder before the time is up. Off until a manager switches it on for a branch.
CREATE TABLE online_deposit_rule (
  tenant_id    uuid NOT NULL REFERENCES tenant(id),
  property_id  uuid NOT NULL,
  active       boolean NOT NULL DEFAULT false,
  -- where a booking came from -> since when guests from there are asked, e.g. {"PHONE": "2026-12-23T09:00:00+00:00"}. Bookings made before that moment are never asked: ticking a source must not write to every guest already booked.
  sources      jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(sources) = 'object'),
  email        boolean NOT NULL DEFAULT true,                                       -- write to guests who have an email address; the others wait for a person to send the message
  remind_hours smallint CHECK (remind_hours BETWEEN 1 AND 72),                      -- this long before the time is up; empty: no reminder
  updated_by   uuid NOT NULL,                                                       -- whoever last set it answers for what is asked in its name
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, property_id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  CHECK (NOT active OR sources <> '{}'::jsonb)
);
ALTER TABLE online_deposit_rule ENABLE ROW LEVEL SECURITY; ALTER TABLE online_deposit_rule FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON online_deposit_rule USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON online_deposit_rule TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON online_deposit_rule TO hos_app;

ALTER TABLE online_payment_request
  ADD COLUMN automatic      boolean NOT NULL DEFAULT false,                         -- made by the rule above; created_by is then whoever set the rule
  ADD COLUMN remind_at      timestamptz,
  ADD COLUMN waiting_for    text CHECK (waiting_for IN ('SEND','REMIND')),          -- the message a person still has to send
  ADD COLUMN email_tried_at timestamptz,                                            -- the server last tried to write to the guest: it tries each message once, then leaves it to a person
  ADD COLUMN told_at        timestamptz,
  ADD COLUMN told_how       text CHECK (told_how IN ('EMAIL','WHATSAPP','OTHER')),
  ADD COLUMN told_by        uuid,                                                   -- empty: the server did
  ADD COLUMN reminded_at    timestamptz,
  ADD COLUMN reminded_how   text CHECK (reminded_how IN ('EMAIL','WHATSAPP','OTHER')),
  ADD COLUMN reminded_by    uuid,
  ADD CONSTRAINT online_payment_request_told CHECK ((told_at IS NULL) = (told_how IS NULL) AND (reminded_at IS NULL) = (reminded_how IS NULL) AND (reminded_at IS NULL OR told_at IS NOT NULL)),
  ADD CONSTRAINT online_payment_request_waiting CHECK (waiting_for IS NULL OR status = 'OPEN');
CREATE INDEX online_payment_request_waiting_idx ON online_payment_request (tenant_id, property_id) WHERE waiting_for IS NOT NULL;

-- the reminder can be worded by the hotel, like the other messages
ALTER TABLE message_template DROP CONSTRAINT message_template_event_check;
ALTER TABLE message_template ADD CONSTRAINT message_template_event_check CHECK (event IN ('RESERVATION_CONFIRMED','DEPOSIT_REQUEST','DEPOSIT_REMINDER','CHECK_IN','PAYMENT_RECEIVED','SERVICE_ORDER','CHECK_OUT','REFUND','DOCUMENT','MAINTENANCE_ASSIGNED','COMPANY_STATEMENT','QUOTATION','RATE_PROPOSAL'));
