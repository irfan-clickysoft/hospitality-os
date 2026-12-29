-- 0180 Events (Phase 2 F1 slice 1): a wedding, a conference or any other event as one record that ties together its functions in the halls,
-- the rooms its guests stay in (a group) and one bill; and halls that say how many they take for each way they can be set up.

-- How a hall can be set up, and how many it then takes (seated, or standing for a reception)
CREATE TABLE space_setup (
  tenant_id    uuid NOT NULL,
  property_id  uuid NOT NULL,
  space_id     uuid NOT NULL,
  style        text NOT NULL CHECK (style IN ('THEATRE','CLASSROOM','BANQUET','CABARET','U_SHAPE','BOARDROOM','RECEPTION')),
  capacity     integer NOT NULL CHECK (capacity BETWEEN 1 AND 2000),
  PRIMARY KEY (tenant_id, space_id, style),
  FOREIGN KEY (tenant_id, property_id, space_id) REFERENCES space (tenant_id, property_id, id) ON DELETE CASCADE
);

-- The event: what it is, who it is for, its dates, its group (for the rooms) and its one bill. The bill is a MASTER bill: when the event has a
-- group, it is the group's bill too, so the guests' rooms moved onto the group bill and the event's halls and catering are paid for together.
CREATE TABLE event (
  tenant_id          uuid NOT NULL,
  id                 uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id        uuid NOT NULL,
  number             text NOT NULL,
  name               text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 160),
  kind               text NOT NULL CHECK (kind IN ('WEDDING','CONFERENCE','MEETING','PARTY','OTHER')),
  status             text NOT NULL DEFAULT 'TENTATIVE' CHECK (status IN ('TENTATIVE','DEFINITE','CANCELLED')),
  contact_name       text NOT NULL CHECK (length(btrim(contact_name)) BETWEEN 2 AND 160),
  contact_phone      text CHECK (contact_phone IS NULL OR length(contact_phone) <= 30),
  contact_email      text CHECK (contact_email IS NULL OR length(contact_email) <= 200),
  company_id         uuid,
  group_id           uuid,
  folio_id           uuid NOT NULL,
  first_date         date NOT NULL,
  last_date          date NOT NULL,
  expected_guests    integer CHECK (expected_guests IS NULL OR expected_guests BETWEEN 1 AND 5000),
  note               text CHECK (note IS NULL OR length(note) <= 1000),
  cancel_reason      text,
  status_changed_at  timestamptz,
  status_changed_by  uuid,
  created_by         uuid NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  version            integer NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, property_id, id),
  UNIQUE (tenant_id, property_id, number),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES company (tenant_id, id),
  FOREIGN KEY (tenant_id, group_id) REFERENCES reservation_group (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id, folio_id) REFERENCES folio (tenant_id, property_id, id),
  CHECK (last_date >= first_date AND last_date - first_date <= 30),
  CHECK ((status = 'CANCELLED') = (cancel_reason IS NOT NULL))
);
CREATE UNIQUE INDEX event_one_per_group ON event (tenant_id, group_id) WHERE group_id IS NOT NULL;     -- a group's rooms belong to one event
CREATE INDEX event_dates_idx ON event (tenant_id, property_id, first_date);

-- The programme: what happens when (registration, the keynote, tea, the baraat arriving), on its own or within one of the event's functions
CREATE TABLE event_agenda_item (
  tenant_id         uuid NOT NULL,
  id                uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id       uuid NOT NULL,
  event_id          uuid NOT NULL,
  on_date           date NOT NULL,
  starts_at         time NOT NULL,
  ends_at           time,
  title             text NOT NULL CHECK (length(btrim(title)) BETWEEN 2 AND 160),
  space_booking_id  uuid,
  note              text CHECK (note IS NULL OR length(note) <= 300),
  created_by        uuid NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id, event_id) REFERENCES event (tenant_id, property_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, space_booking_id) REFERENCES space_booking (tenant_id, id),
  CHECK (ends_at IS NULL OR ends_at > starts_at)
);
CREATE INDEX event_agenda_idx ON event_agenda_item (tenant_id, event_id, on_date, starts_at);

-- A hall hire can be one of an event's functions: it is set up in a style, and its charge goes on the event's bill
ALTER TABLE space_booking ADD COLUMN event_id uuid;
ALTER TABLE space_booking ADD COLUMN setup_style text CHECK (setup_style IS NULL OR setup_style IN ('THEATRE','CLASSROOM','BANQUET','CABARET','U_SHAPE','BOARDROOM','RECEPTION'));
ALTER TABLE space_booking ADD CONSTRAINT space_booking_event_fk FOREIGN KEY (tenant_id, property_id, event_id) REFERENCES event (tenant_id, property_id, id);
ALTER TABLE space_booking DROP CONSTRAINT space_booking_bill_to_check;
ALTER TABLE space_booking ADD CONSTRAINT space_booking_bill_to_check CHECK (bill_to IN ('STAY','SEPARATE','EVENT'));
ALTER TABLE space_booking DROP CONSTRAINT space_booking_check1;
ALTER TABLE space_booking ADD CONSTRAINT space_booking_bill_check CHECK (
  (bill_to = 'STAY' AND reservation_id IS NOT NULL AND company_id IS NULL AND event_id IS NULL)
  OR (bill_to = 'SEPARATE' AND reservation_id IS NULL AND folio_id IS NOT NULL AND event_id IS NULL)
  OR (bill_to = 'EVENT' AND reservation_id IS NULL AND folio_id IS NOT NULL AND event_id IS NOT NULL));
CREATE INDEX space_booking_event_idx ON space_booking (tenant_id, event_id) WHERE event_id IS NOT NULL;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['space_setup','event','event_agenda_item'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO hos_app', t);
  END LOOP;
END $$;
GRANT DELETE ON space_setup, event_agenda_item TO hos_app;     -- a setup style a hall no longer offers, an agenda line taken off
