-- 0129 The booking page's last steps (docs/booking-page.md, step 3): the guest's details on the hold, the booking it becomes, the guest's yes to
-- offers kept on its own, and the one bank account each branch shows its guests in full for transfers.

-- What the guest typed while the rooms were held. Kept only while the hold is open: once it ends (booked, run out, given back or handed to the
-- desk as a call-back request) these are cleared, and the details live on in the booking's guest record or in the call-back request.
ALTER TABLE booking_hold
  ADD COLUMN guest_name        text CHECK (guest_name IS NULL OR length(guest_name) <= 160),
  ADD COLUMN guest_phone       text CHECK (guest_phone IS NULL OR length(guest_phone) <= 25),
  ADD COLUMN guest_email       text CHECK (guest_email IS NULL OR length(guest_email) <= 254),
  ADD COLUMN guest_nationality char(2),
  ADD COLUMN requests          text CHECK (requests IS NULL OR length(requests) <= 1000),
  ADD COLUMN arrival_time      time,
  ADD COLUMN offers            boolean NOT NULL DEFAULT false,
  ADD COLUMN callback_id       uuid,
  ADD CONSTRAINT booking_hold_callback_fk FOREIGN KEY (tenant_id, callback_id) REFERENCES callback_request (tenant_id, id);
-- A hold the page could not book by itself (B-10) ends as CALL_BACK: the desk calls the guest from the request it made.
ALTER TABLE booking_hold DROP CONSTRAINT booking_hold_status_check;
ALTER TABLE booking_hold ADD CONSTRAINT booking_hold_status_check CHECK (status IN ('ACTIVE','CONVERTED','EXPIRED','RELEASED','CALL_BACK'));
ALTER TABLE booking_hold ADD CONSTRAINT booking_hold_callback_check CHECK (status <> 'CALL_BACK' OR callback_id IS NOT NULL);

-- A guest's yes to offers, apart from the booking: when, where, and the words they agreed to. Only a yes is written; an unticked box writes nothing.
CREATE TABLE guest_consent (
  tenant_id       uuid NOT NULL REFERENCES tenant(id),
  id              uuid NOT NULL DEFAULT gen_random_uuid(),
  guest_id        uuid NOT NULL,
  kind            text NOT NULL CHECK (kind IN ('OFFERS')),
  source          text NOT NULL CHECK (source IN ('BOOKING_PAGE')),
  reservation_id  uuid,
  words           text NOT NULL CHECK (length(words) <= 600),
  given_at        timestamptz NOT NULL DEFAULT now(),
  withdrawn_at    timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, guest_id) REFERENCES guest (tenant_id, id),
  FOREIGN KEY (tenant_id, reservation_id) REFERENCES reservation (tenant_id, id)
);
CREATE INDEX guest_consent_guest ON guest_consent (tenant_id, guest_id);

-- The one account a branch's guests see in full (bank, title, account number, IBAN) to pay by transfer (B-7). Finance chooses it. Every other
-- account is shown to guests by its bank and last four digits only, as before.
CREATE TABLE guest_bank_account (
  tenant_id           uuid NOT NULL REFERENCES tenant(id),
  property_id         uuid NOT NULL,
  payment_account_id  uuid NOT NULL,
  chosen_by           uuid,
  chosen_at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, property_id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, payment_account_id) REFERENCES payment_account (tenant_id, id)
);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['guest_consent','guest_bank_account'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON guest_consent TO hos_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON guest_bank_account TO hos_app;
