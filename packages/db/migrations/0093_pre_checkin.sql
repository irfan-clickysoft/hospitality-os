-- 0093 Pre-check-in: before arriving, the guest sends from their booking page who is coming (names, ID, nationality), when they expect to arrive and why,
-- and may add photos of their ID cards. At check-in the desk fills the registration card from it and still checks the cards themselves.
-- ID numbers are encrypted at rest (AES-256-GCM, bound to tenant + booking) like the registration card's; only the last characters are kept readable.
CREATE TABLE pre_checkin (
  tenant_id        uuid NOT NULL,
  id               uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id      uuid NOT NULL,
  reservation_id   uuid NOT NULL,
  guests           jsonb NOT NULL CHECK (jsonb_typeof(guests) = 'array' AND jsonb_array_length(guests) BETWEEN 1 AND 12),
  arrival_time     time,
  purpose_of_visit text CHECK (purpose_of_visit IS NULL OR length(purpose_of_visit) <= 80),
  note             text CHECK (note IS NULL OR length(note) <= 500),
  agreed_at        timestamptz NOT NULL,                     -- the guest confirmed the details are right and accepted the house rules
  submitted_at     timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  edits            integer NOT NULL DEFAULT 1,
  used_at          timestamptz,                              -- the desk filled a check-in from it
  used_by          uuid,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, reservation_id),
  FOREIGN KEY (tenant_id, reservation_id) REFERENCES reservation (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id)
);

CREATE TABLE pre_checkin_file (
  tenant_id      uuid NOT NULL,
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  pre_checkin_id uuid NOT NULL,
  guest_index    smallint CHECK (guest_index IS NULL OR guest_index BETWEEN 0 AND 11),
  side           text NOT NULL DEFAULT 'FRONT' CHECK (side IN ('FRONT','BACK','PAGE','OTHER')),
  file_name      text NOT NULL,
  content_type   text NOT NULL,
  size_bytes     integer NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, pre_checkin_id) REFERENCES pre_checkin (tenant_id, id)
);
CREATE INDEX pre_checkin_file_owner ON pre_checkin_file (tenant_id, pre_checkin_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['pre_checkin','pre_checkin_file'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON pre_checkin TO hos_app;
GRANT SELECT, INSERT, DELETE ON pre_checkin_file TO hos_app;
