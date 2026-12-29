-- Phase 2, work package D3, slice 3 (docs/opera-gap-analysis/03-phase-2-plan.md): offers to guests (22.07, 22.08, 24.01, 24.02, 24.03, 24.06, 24.08, 09.17, 01.06).
--   offer        what a branch offers guests before they arrive and during the stay: an upgrade to a better room type for a price a night, a late check-out
--                until a time, or an extra from the branch's list (a pick-up, breakfast, a cake) at an offer price. Each has the dates of stay it is for,
--                how many days before arrival it shows, and how many can be taken for one day.
--   offer_event  each booking an offer was shown to (on the booking page, or to the desk at check-in) and each offer taken, with what it came to.
--                Kept as it happened: the offers report counts from it.
-- An offer taken changes the booking or adds the charge, through the extras and fixed charges of D1 slice 2; nothing is paid online here. A guest
-- takes one on their booking page with no member of staff, so an extra and its fixed charge may now have no one who booked it. A late check-out
-- bought moves the time from which the late check-out fee applies for that room (reservation_room.late_until).

CREATE TABLE offer (
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  id                 uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id        uuid NOT NULL,
  kind               text NOT NULL CHECK (kind IN ('UPGRADE','LATE_CHECKOUT','EXTRA')),
  name               text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 80),
  description        text CHECK (description IS NULL OR length(description) <= 300),
  addon_id           uuid,                                                                          -- a late check-out or an extra: what it posts as
  to_room_type_id    uuid,                                                                          -- an upgrade: the better room type
  from_room_type_ids uuid[] NOT NULL DEFAULT '{}',                                                  -- an upgrade: from which room types
  until_time         time,                                                                          -- a late check-out: until when
  price_minor        bigint NOT NULL CHECK (price_minor > 0 AND price_minor <= 100000000),          -- an upgrade: a night; anything else: once
  valid_from         date,                                                                          -- for stays (an upgrade: arriving; a late check-out: leaving; an extra: its day) from
  valid_to           date,                                                                          -- and to these dates; no date: always
  days_before        smallint NOT NULL DEFAULT 14 CHECK (days_before BETWEEN 0 AND 90),             -- shown on the booking page from this many days before arrival
  daily_limit        smallint CHECK (daily_limit BETWEEN 1 AND 100),                                -- how many can be taken for one day; none: as many as there are
  status             text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','INACTIVE')),
  version            integer NOT NULL DEFAULT 1,
  created_by         uuid NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, addon_id) REFERENCES addon (tenant_id, id),
  FOREIGN KEY (tenant_id, to_room_type_id) REFERENCES room_type (tenant_id, id),
  CHECK (kind <> 'UPGRADE' OR (to_room_type_id IS NOT NULL AND cardinality(from_room_type_ids) > 0 AND addon_id IS NULL AND NOT (to_room_type_id = ANY (from_room_type_ids)))),
  CHECK (kind = 'UPGRADE' OR (addon_id IS NOT NULL AND to_room_type_id IS NULL AND cardinality(from_room_type_ids) = 0)),
  CHECK ((kind = 'LATE_CHECKOUT') = (until_time IS NOT NULL)),
  CHECK (valid_to IS NULL OR valid_from IS NULL OR valid_to >= valid_from)
);
CREATE INDEX offer_property ON offer (tenant_id, property_id) WHERE status = 'ACTIVE';

CREATE TABLE offer_event (
  tenant_id           uuid NOT NULL REFERENCES tenant(id),
  id                  uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id         uuid NOT NULL,
  offer_id            uuid NOT NULL,
  reservation_id      uuid NOT NULL,
  reservation_room_id uuid,                                                                         -- the room it was taken for
  kind                text NOT NULL CHECK (kind IN ('SHOWN','TAKEN')),
  channel             text NOT NULL CHECK (channel IN ('GUEST_PAGE','DESK')),
  service_date        date,                                                                         -- taken: the day it counts for, against the daily limit
  quantity            smallint NOT NULL DEFAULT 1 CHECK (quantity BETWEEN 1 AND 400),               -- taken: nights of an upgrade, or 1
  amount_minor        bigint NOT NULL DEFAULT 0 CHECK (amount_minor >= 0),                          -- taken: what it came to before tax
  stay_extra_id       uuid,
  fixed_charge_id     uuid,
  business_date       date NOT NULL,                                                                -- the branch's business date when it was shown or taken: the report counts by it
  created_by          uuid,                                                                         -- no one: the guest, on their booking page
  created_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, offer_id) REFERENCES offer (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id, reservation_id) REFERENCES reservation (tenant_id, property_id, id),
  FOREIGN KEY (tenant_id, reservation_room_id) REFERENCES reservation_room (tenant_id, id),
  FOREIGN KEY (tenant_id, stay_extra_id) REFERENCES stay_extra (tenant_id, id),
  FOREIGN KEY (tenant_id, fixed_charge_id) REFERENCES fixed_charge (tenant_id, id),
  CHECK (kind = 'SHOWN' OR (reservation_room_id IS NOT NULL AND service_date IS NOT NULL))
);
CREATE UNIQUE INDEX offer_event_shown_uq ON offer_event (tenant_id, offer_id, reservation_id, channel) WHERE kind = 'SHOWN';
CREATE UNIQUE INDEX offer_event_taken_uq ON offer_event (tenant_id, offer_id, reservation_room_id) WHERE kind = 'TAKEN';
CREATE INDEX offer_event_day ON offer_event (tenant_id, offer_id, service_date) WHERE kind = 'TAKEN';
CREATE INDEX offer_event_when ON offer_event (tenant_id, property_id, business_date);

ALTER TABLE stay_extra ALTER COLUMN created_by DROP NOT NULL;
ALTER TABLE fixed_charge ALTER COLUMN created_by DROP NOT NULL;
ALTER TABLE reservation_room ADD COLUMN late_until time;

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['offer','offer_event'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON offer TO hos_app;
GRANT SELECT, INSERT ON offer_event TO hos_app;
