-- 0094 Guest sign-in for the guest app: a one-time code sent to the guest's email (a phone code follows once an SMS or WhatsApp account exists),
-- then a session that shows the guest their stays at this business. A guest is whoever the hotel's guest records name with that address.
-- Codes and session tokens are stored only as hashes.
CREATE TABLE guest_login_code (
  tenant_id   uuid NOT NULL REFERENCES tenant(id),
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  channel     text NOT NULL CHECK (channel IN ('EMAIL','PHONE')),
  address     text NOT NULL CHECK (length(address) BETWEEN 3 AND 254),        -- lower-case email, or the phone number as +92…
  code_hash   text NOT NULL,
  attempts    smallint NOT NULL DEFAULT 0,
  sent        boolean NOT NULL DEFAULT false,                                 -- false when no guest has this address: nothing was sent, but the answer looked the same
  ip          text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX guest_login_code_addr ON guest_login_code (tenant_id, channel, address, created_at DESC);

CREATE TABLE guest_session (
  tenant_id    uuid NOT NULL REFERENCES tenant(id),
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  channel      text NOT NULL CHECK (channel IN ('EMAIL','PHONE')),
  address      text NOT NULL,
  token_hash   text NOT NULL UNIQUE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX guest_session_addr ON guest_session (tenant_id, channel, address);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['guest_login_code','guest_session'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON guest_login_code, guest_session TO hos_app;

-- the sign-in email is kept like every other email the system sends
ALTER TABLE email_message DROP CONSTRAINT email_message_purpose_check;
ALTER TABLE email_message ADD CONSTRAINT email_message_purpose_check CHECK (purpose IN ('GUEST','COMPANY','QUOTATION','PROPOSAL','REPORT','BRIEF','DIGEST','SIGN_IN'));
