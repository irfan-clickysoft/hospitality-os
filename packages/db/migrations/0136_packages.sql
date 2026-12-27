-- Phase 2, work package D1: packages. A package is a priced bundle (breakfast, half board, an airport transfer) whose parts are posted to their own charge codes,
-- so the day's revenue and its tax show rooms and food apart. A rate plan can include packages: the price a guest pays stays the plan's price, and each night
-- the audit carves the parts out of the room charge. What a booking line includes is fixed when it is booked (reservation_room.package_parts), so a later
-- change to a package never changes a booking that was already made.

CREATE TABLE package (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id   uuid NOT NULL,
  code          text NOT NULL CHECK (code ~ '^[A-Z0-9_-]{2,16}$'),
  name          text NOT NULL CHECK (length(name) BETWEEN 2 AND 80),
  description   text CHECK (description IS NULL OR length(description) <= 500),
  exclusions    text[] NOT NULL DEFAULT '{}' CHECK (cardinality(exclusions) <= 20),     -- what it leaves out, printed on the confirmation (09.10)
  sell_from     date,                                                                  -- a promotion: the first and last day it can be sold (09.06)
  sell_to       date,
  status        text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','INACTIVE')),
  version       integer NOT NULL DEFAULT 1,
  created_by    uuid NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, property_id, code),
  UNIQUE (tenant_id, property_id, id),
  CHECK (sell_from IS NULL OR sell_to IS NULL OR sell_to >= sell_from),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id)
);

-- What a package includes (09.09). A part with no price is listed on the confirmation and posts nothing (free Wi-Fi, a welcome drink).
CREATE TABLE package_part (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  package_id    uuid NOT NULL,
  sort_order    integer NOT NULL DEFAULT 0,
  name          text NOT NULL CHECK (length(name) BETWEEN 2 AND 80),
  txn_code      text NOT NULL CHECK (txn_code IN ('FNB','FNB_DIGITAL','LAUNDRY','TRANSPORT_OWNED','TRANSPORT_THIRDPARTY','MINIBAR','MISC')),
  price_minor   bigint NOT NULL CHECK (price_minor >= 0 AND price_minor <= 100000000),
  basis         text NOT NULL DEFAULT 'PER_ROOM' CHECK (basis IN ('PER_ROOM','PER_ADULT','PER_CHILD','PER_PERSON')),
  rhythm        text NOT NULL DEFAULT 'EACH_NIGHT' CHECK (rhythm IN ('EACH_NIGHT','ARRIVAL_NIGHT')),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, package_id) REFERENCES package (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX package_part_package ON package_part (tenant_id, package_id, sort_order);

-- The packages a rate plan includes in its price (08.10). Bookings made on the plan from then on carry them.
CREATE TABLE rate_plan_package (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  rate_plan_id  uuid NOT NULL,
  package_id    uuid NOT NULL,
  created_by    uuid NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, rate_plan_id, package_id),
  FOREIGN KEY (tenant_id, rate_plan_id) REFERENCES rate_plan (tenant_id, id),
  FOREIGN KEY (tenant_id, package_id) REFERENCES package (tenant_id, id)
);

-- The parts a booking line's rate included when it was booked; null for lines booked before packages, or on a plan without any.
ALTER TABLE reservation_room ADD COLUMN package_parts jsonb;

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['package','package_part','rate_plan_package'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO hos_app', t);
  END LOOP;
END $$;
GRANT DELETE ON package_part, rate_plan_package TO hos_app;
