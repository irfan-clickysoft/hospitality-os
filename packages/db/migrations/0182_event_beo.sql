-- 0182 Events: the banquet event order (Phase 2 F1 slice 3). The BEO is the event as each department works it: the functions in the halls, the
-- agenda, the food and drink, the package and what it comes to, and what each department is asked to do. It is issued in numbered revisions,
-- each kept as it was issued, with what changed since the one before; the client's signature on a revision is recorded once.

-- What a department is asked to do for the event, or for one of its functions ("stage on the north wall", "two cordless microphones")
CREATE TABLE event_instruction (
  tenant_id         uuid NOT NULL,
  id                uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id       uuid NOT NULL,
  event_id          uuid NOT NULL,
  space_booking_id  uuid,
  department        text NOT NULL CHECK (department IN ('KITCHEN','SERVICE','SETUP','AV','DECOR','FRONT_DESK','HOUSEKEEPING','SECURITY','ACCOUNTS','OTHER')),
  body              text NOT NULL CHECK (length(btrim(body)) BETWEEN 2 AND 1000),
  created_by        uuid NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_by        uuid,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  version           integer NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id, event_id) REFERENCES event (tenant_id, property_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, space_booking_id) REFERENCES space_booking (tenant_id, id)
);
CREATE INDEX event_instruction_idx ON event_instruction (tenant_id, event_id, department, created_at);

-- An issued BEO: its content as issued, which sections changed since the revision before, and the client's signature once recorded
CREATE TABLE event_beo (
  tenant_id          uuid NOT NULL,
  id                 uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id        uuid NOT NULL,
  event_id           uuid NOT NULL,
  revision           integer NOT NULL CHECK (revision >= 1),
  content            jsonb NOT NULL,
  changed            text[] NOT NULL DEFAULT '{}',
  note               text CHECK (note IS NULL OR length(btrim(note)) BETWEEN 1 AND 300),     -- what changed, in a word: "guests up to 250"
  issued_by          uuid NOT NULL,
  issued_at          timestamptz NOT NULL DEFAULT now(),
  signed_by          text CHECK (signed_by IS NULL OR length(btrim(signed_by)) BETWEEN 2 AND 160),
  signed_on          date,
  sign_recorded_by   uuid,
  sign_recorded_at   timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, event_id, revision),
  FOREIGN KEY (tenant_id, property_id, event_id) REFERENCES event (tenant_id, property_id, id) ON DELETE CASCADE,
  CHECK ((signed_by IS NULL) = (signed_on IS NULL) AND (signed_by IS NULL) = (sign_recorded_at IS NULL) AND (signed_by IS NULL) = (sign_recorded_by IS NULL))
);

-- An issued revision stays as it was issued: only the client's signature is added to it, once
CREATE OR REPLACE FUNCTION event_beo_as_issued() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.id IS DISTINCT FROM OLD.id OR NEW.property_id IS DISTINCT FROM OLD.property_id
     OR NEW.event_id IS DISTINCT FROM OLD.event_id OR NEW.revision IS DISTINCT FROM OLD.revision OR NEW.content IS DISTINCT FROM OLD.content
     OR NEW.changed IS DISTINCT FROM OLD.changed OR NEW.note IS DISTINCT FROM OLD.note OR NEW.issued_by IS DISTINCT FROM OLD.issued_by
     OR NEW.issued_at IS DISTINCT FROM OLD.issued_at THEN
    RAISE EXCEPTION 'An issued BEO revision cannot be changed' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.signed_by IS NOT NULL THEN
    RAISE EXCEPTION 'The client''s signature on a BEO revision is recorded once' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER event_beo_as_issued BEFORE UPDATE ON event_beo FOR EACH ROW EXECUTE FUNCTION event_beo_as_issued();

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['event_instruction','event_beo'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO hos_app', t);
  END LOOP;
END $$;
-- an instruction can be taken off; an issued revision cannot
GRANT DELETE ON event_instruction TO hos_app;
