-- 0129 Phase 1, work package A2 (docs/opera-gap-analysis/01-phase-1-plan.md): desk services and traces.
--   guest_message       a message taken for a guest in the house, shown on the room until someone delivers it (06.21, 14.03)
--   wake_up_call        a call booked for a time, listed for the night shift and recorded when made (06.22, 14.05)
--   trace               a dated instruction for one department, on a booking or on its own as a reminder (14.02, 14.13)
--   reservation_file    a copy kept with a booking: a company letter, a voucher, an ID copy (04.30). The file is on the private disk; this is the index.

CREATE TABLE guest_message (
  tenant_id           uuid NOT NULL REFERENCES tenant(id),
  id                  uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id         uuid NOT NULL,
  reservation_id      uuid NOT NULL,
  reservation_room_id uuid,                                                   -- the room it is for, on a booking of several rooms
  from_name           text NOT NULL CHECK (length(btrim(from_name)) BETWEEN 1 AND 120),
  from_contact        text CHECK (from_contact IS NULL OR length(from_contact) <= 120),
  message             text NOT NULL CHECK (length(btrim(message)) BETWEEN 2 AND 1000),
  taken_by            uuid NOT NULL,
  taken_at            timestamptz NOT NULL DEFAULT now(),
  delivered_how       text CHECK (delivered_how IN ('IN_PERSON','PHONE','WHATSAPP','NOTE')),
  delivered_by        uuid,
  delivered_at        timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id, reservation_id) REFERENCES reservation (tenant_id, property_id, id),
  FOREIGN KEY (tenant_id, reservation_room_id) REFERENCES reservation_room (tenant_id, id),
  CHECK ((delivered_at IS NULL) = (delivered_by IS NULL) AND (delivered_at IS NULL) = (delivered_how IS NULL))
);
CREATE INDEX guest_message_waiting_idx ON guest_message (tenant_id, property_id) WHERE delivered_at IS NULL;
CREATE INDEX guest_message_res_idx ON guest_message (tenant_id, reservation_id);

CREATE TABLE wake_up_call (
  tenant_id           uuid NOT NULL REFERENCES tenant(id),
  id                  uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id         uuid NOT NULL,
  reservation_id      uuid NOT NULL,
  reservation_room_id uuid NOT NULL,
  call_at             timestamptz NOT NULL,
  note                text CHECK (note IS NULL OR length(note) <= 300),
  created_by          uuid NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  outcome             text CHECK (outcome IN ('ANSWERED','NO_ANSWER','CANCELLED')),   -- NO_ANSWER: the desk went up or called again; the record says so
  outcome_note        text CHECK (outcome_note IS NULL OR length(outcome_note) <= 300),
  closed_by           uuid,
  closed_at           timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id, reservation_id) REFERENCES reservation (tenant_id, property_id, id),
  FOREIGN KEY (tenant_id, reservation_room_id) REFERENCES reservation_room (tenant_id, id),
  CHECK ((outcome IS NULL) = (closed_at IS NULL) AND (closed_at IS NULL) = (closed_by IS NULL))
);
CREATE INDEX wake_up_call_open_idx ON wake_up_call (tenant_id, property_id, call_at) WHERE closed_at IS NULL;

CREATE TABLE trace (
  tenant_id           uuid NOT NULL REFERENCES tenant(id),
  id                  uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id         uuid NOT NULL,
  reservation_id      uuid,                                                   -- none: a reminder of the department's own
  department          text NOT NULL CHECK (department IN ('FRONT_DESK','HOUSEKEEPING','KITCHEN','MAINTENANCE','CASHIER')),
  due_date            date NOT NULL,                                          -- the business date it shows on
  message             text NOT NULL CHECK (length(btrim(message)) BETWEEN 2 AND 500),
  created_by          uuid NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  done_by             uuid,
  done_at             timestamptz,
  done_note           text CHECK (done_note IS NULL OR length(done_note) <= 300),
  removed_by          uuid,
  removed_at          timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id, reservation_id) REFERENCES reservation (tenant_id, property_id, id),
  CHECK ((done_at IS NULL) = (done_by IS NULL)),
  CHECK ((removed_at IS NULL) = (removed_by IS NULL)),
  CHECK (done_at IS NULL OR removed_at IS NULL)
);
CREATE INDEX trace_open_idx ON trace (tenant_id, property_id, department, due_date) WHERE done_at IS NULL AND removed_at IS NULL;
CREATE INDEX trace_res_idx ON trace (tenant_id, reservation_id) WHERE reservation_id IS NOT NULL;

CREATE TABLE reservation_file (
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id    uuid NOT NULL,
  reservation_id uuid NOT NULL,
  kind           text NOT NULL CHECK (kind IN ('COMPANY_LETTER','VOUCHER','ID_COPY','OTHER')),
  file_name      text NOT NULL CHECK (file_name ~ '^[0-9a-f]{32}\.(pdf|jpg|png|webp)$'),
  original_name  text NOT NULL CHECK (length(original_name) BETWEEN 1 AND 200),
  content_type   text NOT NULL,
  size_bytes     bigint NOT NULL CHECK (size_bytes > 0),
  uploaded_by    uuid NOT NULL,
  uploaded_at    timestamptz NOT NULL DEFAULT now(),
  removed_at     timestamptz,
  removed_by     uuid,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id, reservation_id) REFERENCES reservation (tenant_id, property_id, id),
  CHECK ((removed_at IS NULL) = (removed_by IS NULL))
);
CREATE INDEX reservation_file_res_idx ON reservation_file (tenant_id, reservation_id) WHERE removed_at IS NULL;

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['guest_message','wake_up_call','trace','reservation_file'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO hos_app', t);
  END LOOP;
END $$;
