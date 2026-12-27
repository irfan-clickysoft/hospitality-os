-- 0139 The booking page's last steps (docs/booking-page.md, step 3): the guest's details on the hold, the booking it becomes, the guest's yes to
-- offers kept with the rest of their consent, and the one bank account each branch shows its guests in full for transfers.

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

-- A guest's yes to offers goes where the desk keeps consent (guest_consent, 0130): one row for each way to reach them and what for. The guest
-- gives or takes it back themselves on the booking page and from the link in its emails, so no staff member records it. For a yes the guest
-- gave themselves, the words they agreed to and the booking they made are kept with it.
ALTER TABLE guest_consent ALTER COLUMN recorded_by DROP NOT NULL;
ALTER TABLE guest_consent DROP CONSTRAINT guest_consent_source_check;
ALTER TABLE guest_consent ADD CONSTRAINT guest_consent_source_check CHECK (source IN ('ASKED_AT_DESK','GUEST_FORM','GUEST_REQUEST','PHONE','BOOKING_PAGE','EMAIL_LINK'));
ALTER TABLE guest_consent
  ADD COLUMN words           text CHECK (words IS NULL OR length(words) <= 600),
  ADD COLUMN reservation_id  uuid,
  ADD CONSTRAINT guest_consent_reservation_fk FOREIGN KEY (tenant_id, reservation_id) REFERENCES reservation (tenant_id, id),
  ADD CONSTRAINT guest_consent_by_check CHECK (recorded_by IS NOT NULL OR source IN ('BOOKING_PAGE','EMAIL_LINK'));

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
  FOREACH t IN ARRAY ARRAY['guest_bank_account'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON guest_bank_account TO hos_app;
