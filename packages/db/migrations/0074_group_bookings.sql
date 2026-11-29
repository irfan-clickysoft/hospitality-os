-- 0074 Group bookings: a named group (wedding party, tour, company event) holds rooms as a block until a cutoff date; each booking made for the group takes a room out of the block.
CREATE TABLE reservation_group (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id   uuid NOT NULL,
  seq           integer NOT NULL CHECK (seq > 0),
  name          text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 120),
  contact_name  text NOT NULL CHECK (length(btrim(contact_name)) BETWEEN 2 AND 120),
  contact_phone text CHECK (contact_phone IS NULL OR length(btrim(contact_phone)) BETWEEN 5 AND 30),
  contact_email text CHECK (contact_email IS NULL OR length(btrim(contact_email)) BETWEEN 5 AND 200),
  company_id    uuid,
  cutoff_date   date NOT NULL,              -- rooms stay held through the end of this date; unused ones then go back on sale
  status        text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','CANCELLED')),
  notes         text,
  created_by    uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  cancelled_at  timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, property_id, seq),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES company (tenant_id, id)
);
CREATE TABLE group_block (
  tenant_id    uuid NOT NULL REFERENCES tenant(id),
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  group_id     uuid NOT NULL,
  property_id  uuid NOT NULL,
  room_type_id uuid NOT NULL,
  arrival      date NOT NULL,
  departure    date NOT NULL,
  rooms        integer NOT NULL CHECK (rooms BETWEEN 1 AND 100),
  released_at  timestamptz,                 -- set when the unused rooms went back on sale (cutoff, manual release or group cancelled)
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CHECK (departure > arrival),
  FOREIGN KEY (tenant_id, group_id) REFERENCES reservation_group (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id, room_type_id) REFERENCES room_type (tenant_id, property_id, id)
);
-- One row per block per night, so a guest who stays fewer nights than the block only uses those nights.
CREATE TABLE group_block_night (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  block_id      uuid NOT NULL,
  business_date date NOT NULL,
  rooms         integer NOT NULL CHECK (rooms > 0),
  picked        integer NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, block_id, business_date),
  CHECK (picked >= 0 AND picked <= rooms),
  FOREIGN KEY (tenant_id, block_id) REFERENCES group_block (tenant_id, id)
);
ALTER TABLE reservation ADD COLUMN group_id uuid;
ALTER TABLE reservation ADD CONSTRAINT reservation_group_fk FOREIGN KEY (tenant_id, group_id) REFERENCES reservation_group (tenant_id, id);
CREATE INDEX reservation_group_idx ON reservation (tenant_id, group_id) WHERE group_id IS NOT NULL;
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['reservation_group','group_block','group_block_night'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO hos_app', t);
  END LOOP;
END $$;
