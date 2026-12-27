-- Phase 2, work package D1, slice 2: extras booked with the stay (09.05, 09.16, 04.26).
--   addon       the property's list of extras a guest can add: an airport pick-up, a cake, late check-out. Each has a price and the charge code it posts to.
--   stay_extra  an extra booked on one room of a booking: what it is, how many, on which day and at what time, and for a transfer the flight and pick-up place;
--               or a package added to that one booking on top of its rate (04.26).
-- The bill gets an extra through the fixed charges of Phase 1 (0132): one charge on the night of its day, or, for a package, one charge for each part every night.
-- So the night audit and check-out post it, and the money a booking owes counts it before it posts.

CREATE TABLE addon (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id   uuid NOT NULL,
  code          text NOT NULL CHECK (code ~ '^[A-Z0-9_-]{2,16}$'),
  name          text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 80),
  description   text CHECK (description IS NULL OR length(description) <= 300),
  kind          text NOT NULL DEFAULT 'ITEM' CHECK (kind IN ('ITEM','TRANSFER')),                   -- a transfer asks for the flight, the time and where to meet
  txn_code      text NOT NULL CHECK (txn_code IN ('FNB','FNB_DIGITAL','LAUNDRY','TRANSPORT_OWNED','TRANSPORT_THIRDPARTY','MINIBAR','MISC')),
  price_minor   bigint NOT NULL CHECK (price_minor > 0 AND price_minor <= 100000000),
  status        text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','INACTIVE')),
  version       integer NOT NULL DEFAULT 1,
  created_by    uuid NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, property_id, code),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id)
);

CREATE TABLE stay_extra (
  tenant_id           uuid NOT NULL REFERENCES tenant(id),
  id                  uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id         uuid NOT NULL,
  reservation_id      uuid NOT NULL,
  reservation_room_id uuid NOT NULL,
  addon_id            uuid,
  package_id          uuid,
  name                text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 80),                -- as it was when booked
  kind                text NOT NULL CHECK (kind IN ('ITEM','TRANSFER','PACKAGE')),
  quantity            smallint NOT NULL DEFAULT 1 CHECK (quantity BETWEEN 1 AND 20),
  service_date        date NOT NULL,                                                              -- the day it happens: the pick-up, the cake; for a package, its first night
  service_time        time,
  details             jsonb,                                                                      -- a transfer: which way, the flight, where to meet, how many people; any extra: a note
  created_by          uuid NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  cancelled_by        uuid,
  cancelled_at        timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id, reservation_id) REFERENCES reservation (tenant_id, property_id, id),
  FOREIGN KEY (tenant_id, reservation_room_id) REFERENCES reservation_room (tenant_id, id),
  FOREIGN KEY (tenant_id, addon_id) REFERENCES addon (tenant_id, id),
  FOREIGN KEY (tenant_id, package_id) REFERENCES package (tenant_id, id),
  CHECK ((addon_id IS NULL) <> (package_id IS NULL)),
  CHECK ((kind = 'PACKAGE') = (package_id IS NOT NULL)),
  CHECK ((cancelled_at IS NULL) = (cancelled_by IS NULL))
);
CREATE INDEX stay_extra_booking ON stay_extra (tenant_id, reservation_id);
CREATE INDEX stay_extra_day ON stay_extra (tenant_id, property_id, service_date) WHERE cancelled_at IS NULL;

-- The fixed charges that post an extra to the bill. They are stopped when the extra is cancelled, and only then.
ALTER TABLE fixed_charge ADD COLUMN stay_extra_id uuid;
ALTER TABLE fixed_charge ADD FOREIGN KEY (tenant_id, stay_extra_id) REFERENCES stay_extra (tenant_id, id);
CREATE INDEX fixed_charge_extra ON fixed_charge (tenant_id, stay_extra_id) WHERE stay_extra_id IS NOT NULL;

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['addon','stay_extra'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO hos_app', t);
  END LOOP;
END $$;
