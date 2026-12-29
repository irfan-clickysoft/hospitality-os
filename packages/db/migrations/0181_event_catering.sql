-- 0181 Events: catering and packages (Phase 2 F1 slice 2). Each branch keeps a list of catering menus priced per head; an event lists the food
-- and drink it needs, day by day and function by function; and an event can be sold as a package at a price per person, whose share for the
-- hall, the food and anything else is charged as hall, food and other revenue so that tax and the revenue reports stay right.

-- A set menu for functions: what is served, and the price per head
CREATE TABLE catering_menu (
  tenant_id            uuid NOT NULL,
  id                   uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id          uuid NOT NULL,
  name                 text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 80),
  name_ur              text CHECK (name_ur IS NULL OR length(btrim(name_ur)) BETWEEN 1 AND 80),
  meal                 text NOT NULL CHECK (meal IN ('BREAKFAST','LUNCH','DINNER','HI_TEA','COFFEE_BREAK','RECEPTION','OTHER')),
  courses              text[] NOT NULL DEFAULT '{}' CHECK (cardinality(courses) <= 30),
  price_per_head_minor bigint NOT NULL CHECK (price_per_head_minor BETWEEN 0 AND 100000000),
  min_covers           integer CHECK (min_covers IS NULL OR min_covers BETWEEN 1 AND 5000),    -- the kitchen's smallest number for this menu
  active               boolean NOT NULL DEFAULT true,
  version              integer NOT NULL DEFAULT 1,
  created_by           uuid NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, property_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id)
);
CREATE UNIQUE INDEX catering_menu_name ON catering_menu (tenant_id, property_id, lower(btrim(name)));

-- An event package sold at a price per person (the "Gold wedding package"): the sum of its parts, each charged as its own kind of revenue
CREATE TABLE event_package (
  tenant_id    uuid NOT NULL,
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id  uuid NOT NULL,
  name         text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 80),
  name_ur      text CHECK (name_ur IS NULL OR length(btrim(name_ur)) BETWEEN 1 AND 80),
  description  text CHECK (description IS NULL OR length(description) <= 500),
  min_guests   integer CHECK (min_guests IS NULL OR min_guests BETWEEN 1 AND 5000),
  active       boolean NOT NULL DEFAULT true,
  version      integer NOT NULL DEFAULT 1,
  created_by   uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, property_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id)
);
CREATE UNIQUE INDEX event_package_name ON event_package (tenant_id, property_id, lower(btrim(name)));

-- A part of a package and its share of the price per person: the hall, a catering menu, or anything else (welcome drinks, the stage)
CREATE TABLE event_package_part (
  tenant_id         uuid NOT NULL,
  id                uuid NOT NULL DEFAULT gen_random_uuid(),
  package_id        uuid NOT NULL,
  sort_order        integer NOT NULL DEFAULT 0,
  kind              text NOT NULL CHECK (kind IN ('HALL','MENU','ITEM')),
  name              text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 80),
  catering_menu_id  uuid,
  txn_code          text NOT NULL CHECK (txn_code IN ('HALL','FNB','MISC')),
  price_minor       bigint NOT NULL CHECK (price_minor BETWEEN 0 AND 100000000),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, package_id) REFERENCES event_package (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, catering_menu_id) REFERENCES catering_menu (tenant_id, id),
  CHECK ((kind = 'MENU') = (catering_menu_id IS NOT NULL)),
  CHECK ((kind = 'HALL') = (txn_code = 'HALL')),
  CHECK (kind <> 'MENU' OR txn_code = 'FNB')
);
CREATE INDEX event_package_part_idx ON event_package_part (tenant_id, package_id, sort_order);

-- The package an event is sold on: its name and parts as they were when sold (a later change to the package does not change a sale), the
-- guests guaranteed, and once charged, how many were charged for
ALTER TABLE event ADD COLUMN package_id uuid;
ALTER TABLE event ADD COLUMN package_name text;
ALTER TABLE event ADD COLUMN package_guests integer CHECK (package_guests IS NULL OR package_guests BETWEEN 1 AND 5000);
ALTER TABLE event ADD COLUMN package_billed_guests integer CHECK (package_billed_guests IS NULL OR package_billed_guests BETWEEN 1 AND 5000);
ALTER TABLE event ADD COLUMN package_charged_at timestamptz;
ALTER TABLE event ADD COLUMN package_charged_by uuid;
ALTER TABLE event ADD CONSTRAINT event_package_fk FOREIGN KEY (tenant_id, package_id) REFERENCES event_package (tenant_id, id);
ALTER TABLE event ADD CONSTRAINT event_package_check CHECK ((package_id IS NULL) = (package_name IS NULL) AND (package_id IS NULL) = (package_guests IS NULL)
  AND (package_charged_at IS NULL OR package_id IS NOT NULL) AND (package_charged_at IS NULL) = (package_billed_guests IS NULL));

CREATE TABLE event_package_line (
  tenant_id         uuid NOT NULL,
  id                uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id       uuid NOT NULL,
  event_id          uuid NOT NULL,
  sort_order        integer NOT NULL DEFAULT 0,
  kind              text NOT NULL CHECK (kind IN ('HALL','MENU','ITEM')),
  name              text NOT NULL,
  catering_menu_id  uuid,
  txn_code          text NOT NULL CHECK (txn_code IN ('HALL','FNB','MISC')),
  price_minor       bigint NOT NULL CHECK (price_minor >= 0),
  posting_id        uuid,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id, event_id) REFERENCES event (tenant_id, property_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, catering_menu_id) REFERENCES catering_menu (tenant_id, id),
  FOREIGN KEY (tenant_id, posting_id) REFERENCES folio_posting (tenant_id, id)
);
CREATE INDEX event_package_line_idx ON event_package_line (tenant_id, event_id, sort_order);

-- The food and drink an event needs: a menu for so many covers, or anything else by the piece (tea and coffee, a cake), on a day, at a time,
-- within a function or on its own. Planned, then served (and charged, unless the package already pays for it), or cancelled with its function.
CREATE TABLE event_fnb (
  tenant_id         uuid NOT NULL,
  id                uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id       uuid NOT NULL,
  event_id          uuid NOT NULL,
  on_date           date NOT NULL,
  serve_at          time,
  space_booking_id  uuid,
  catering_menu_id  uuid,
  name              text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 120),
  quantity          integer NOT NULL CHECK (quantity BETWEEN 1 AND 5000),            -- covers for a menu, pieces for anything else
  unit_price_minor  bigint NOT NULL CHECK (unit_price_minor BETWEEN 0 AND 100000000),
  in_package        boolean NOT NULL DEFAULT false,
  note              text CHECK (note IS NULL OR length(note) <= 300),                 -- "20 vegetarian", "no nuts"
  status            text NOT NULL DEFAULT 'PLANNED' CHECK (status IN ('PLANNED','SERVED','CANCELLED')),
  posting_id        uuid,
  served_at         timestamptz,
  served_by         uuid,
  created_by        uuid NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  version           integer NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id, event_id) REFERENCES event (tenant_id, property_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, space_booking_id) REFERENCES space_booking (tenant_id, id),
  FOREIGN KEY (tenant_id, catering_menu_id) REFERENCES catering_menu (tenant_id, id),
  FOREIGN KEY (tenant_id, posting_id) REFERENCES folio_posting (tenant_id, id),
  CHECK (NOT in_package OR (unit_price_minor = 0 AND catering_menu_id IS NOT NULL)),
  CHECK ((status = 'SERVED') = (served_at IS NOT NULL)),
  CHECK (posting_id IS NULL OR status = 'SERVED')
);
CREATE INDEX event_fnb_idx ON event_fnb (tenant_id, event_id, on_date, serve_at);
CREATE INDEX event_fnb_function_idx ON event_fnb (tenant_id, space_booking_id) WHERE space_booking_id IS NOT NULL;

-- A function the package pays for: the hall is part of the package's price, so the hire itself charges nothing
ALTER TABLE space_booking ADD COLUMN in_package boolean NOT NULL DEFAULT false;
ALTER TABLE space_booking ADD CONSTRAINT space_booking_in_package_check CHECK (NOT in_package OR (amount_minor = 0 AND event_id IS NOT NULL));

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['catering_menu','event_package','event_package_part','event_package_line','event_fnb'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO hos_app', t);
  END LOOP;
END $$;
-- a package's parts are replaced whole when it is changed; a package taken off an event before it is charged takes its lines with it; a food
-- line still planned can be taken off
GRANT DELETE ON event_package_part, event_package_line, event_fnb TO hos_app;
