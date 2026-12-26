-- 0130 The booking page's emails (docs/booking-page.md, step 5): the confirmation every web booking gets, and for a bank transfer the account,
-- one reminder before the deadline, a word when the money arrived, and a notice if the booking lapsed. In the language the guest booked in.

-- The language the guest used on the page when they booked: their emails are written in it.
ALTER TABLE booking_hold ADD COLUMN language text NOT NULL DEFAULT 'en' CHECK (language IN ('en','ur'));

-- One row per booking and kind of email, so each is sent at most once. The event reader (or, for the reminder, the timed job) writes it; the
-- sending job notes it as SENDING before it hands it to the mail service, so a server that stops in between never sends it twice.
-- SKIPPED says why nothing went: email is not switched on, the address bounced before, it is no longer needed, or it waited too long.
CREATE TABLE booking_email (
  tenant_id         uuid NOT NULL REFERENCES tenant(id),
  id                uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id       uuid NOT NULL,
  reservation_id    uuid NOT NULL,
  kind              text NOT NULL CHECK (kind IN ('BOOKED','CONFIRMED','REMINDER','LAPSED')),
  language          text NOT NULL CHECK (language IN ('en','ur')),
  status            text NOT NULL DEFAULT 'WAITING' CHECK (status IN ('WAITING','SENDING','SENT','FAILED','SKIPPED')),
  reason            text CHECK (reason IS NULL OR length(reason) <= 300),
  email_message_id  uuid,
  created_at        timestamptz NOT NULL DEFAULT now(),
  tried_at          timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, reservation_id, kind),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, reservation_id) REFERENCES reservation (tenant_id, id),
  FOREIGN KEY (tenant_id, email_message_id) REFERENCES email_message (tenant_id, id)
);
CREATE INDEX booking_email_waiting ON booking_email (tenant_id, created_at) WHERE status = 'WAITING';

ALTER TABLE booking_email ENABLE ROW LEVEL SECURITY;
ALTER TABLE booking_email FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON booking_email USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON booking_email TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON booking_email TO hos_app;
