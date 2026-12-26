-- Phase 1, work package A7: sell limits per rate plan, promotion codes, rooms held while a booking is made, and the waiting list.

-- A rate plan sells at most so many rooms a night over a date range, on every channel or on one.
CREATE TABLE rate_plan_sell_limit (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id   uuid NOT NULL,
  rate_plan_id  uuid NOT NULL,
  from_date     date NOT NULL,
  to_date       date NOT NULL,                                                -- the last night it applies to (included)
  channel       text CHECK (channel IS NULL OR channel IN ('DIRECT','PHONE','WALKIN','OTA','CORPORATE','AGENT')),
  max_rooms     integer NOT NULL CHECK (max_rooms >= 0 AND max_rooms <= 1000),
  created_by    uuid NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CHECK (to_date >= from_date AND to_date - from_date <= 730),
  FOREIGN KEY (tenant_id, rate_plan_id) REFERENCES rate_plan (tenant_id, id)
);
CREATE INDEX rate_plan_sell_limit_plan ON rate_plan_sell_limit (tenant_id, rate_plan_id, from_date);

-- A plan that only a promotion code opens; a code opens its plans, with or without a percentage off.
ALTER TABLE rate_plan ADD COLUMN promo_only boolean NOT NULL DEFAULT false;
CREATE TABLE promo_code (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id   uuid NOT NULL,
  code          text NOT NULL CHECK (code ~ '^[A-Z0-9_-]{3,24}$'),
  name          text NOT NULL CHECK (length(name) BETWEEN 2 AND 80),
  discount_bp   integer NOT NULL DEFAULT 0 CHECK (discount_bp BETWEEN 0 AND 10000),   -- percentage off in basis points (1500 = 15%)
  plan_ids      uuid[] NOT NULL CHECK (cardinality(plan_ids) BETWEEN 1 AND 50),
  stay_from     date NOT NULL,
  stay_to       date NOT NULL,                                                -- the last night it may be used for (included)
  book_until    date,                                                         -- the last business day it may be booked on
  max_uses      integer CHECK (max_uses IS NULL OR max_uses >= 1),
  used          integer NOT NULL DEFAULT 0 CHECK (used >= 0),
  status        text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','PAUSED')),
  created_by    uuid NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CHECK (stay_to >= stay_from),
  CHECK (max_uses IS NULL OR used <= max_uses)
);
CREATE UNIQUE INDEX promo_code_unique ON promo_code (tenant_id, property_id, code);
ALTER TABLE reservation ADD COLUMN promo_code_id uuid, ADD FOREIGN KEY (tenant_id, promo_code_id) REFERENCES promo_code (tenant_id, id);

-- Rooms held for a few minutes while someone is making a booking or a quotation, so another desk cannot sell the last one. They are counted in
-- inventory_day.held like an option booking, given back when the booking is made, when the person gives up, or when the time runs out.
CREATE TABLE inventory_session_hold (
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id    uuid NOT NULL,
  room_type_id   uuid NOT NULL,
  arrival        date NOT NULL,
  departure      date NOT NULL,
  rooms          integer NOT NULL CHECK (rooms BETWEEN 1 AND 10),
  purpose        text NOT NULL CHECK (purpose IN ('BOOKING','QUOTATION')),
  user_id        uuid NOT NULL,
  expires_at     timestamptz NOT NULL,
  renewals       integer NOT NULL DEFAULT 0 CHECK (renewals BETWEEN 0 AND 3),
  released_at    timestamptz,
  release_reason text CHECK (release_reason IS NULL OR release_reason IN ('BOOKED','GIVEN_UP','LAPSED')),
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CHECK (departure > arrival AND departure - arrival <= 90),
  CHECK ((released_at IS NULL) = (release_reason IS NULL)),
  FOREIGN KEY (tenant_id, room_type_id) REFERENCES room_type (tenant_id, id)
);
CREATE INDEX inventory_session_hold_live ON inventory_session_hold (tenant_id, expires_at) WHERE released_at IS NULL;
ALTER TABLE inventory_movement DROP CONSTRAINT inventory_movement_ref_type_check;
ALTER TABLE inventory_movement ADD CONSTRAINT inventory_movement_ref_type_check CHECK (ref_type IN ('reservation','group','room_block','session_hold'));

-- Guests waiting for a room on dates that are full. The desk sees when a room frees up and offers it.
CREATE TABLE waitlist_entry (
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id    uuid NOT NULL,
  guest_id       uuid,
  guest_name     text NOT NULL CHECK (length(guest_name) BETWEEN 2 AND 120),
  phone          text CHECK (phone IS NULL OR length(phone) <= 30),
  room_type_id   uuid,                                                        -- null: any room type
  arrival        date NOT NULL,
  departure      date NOT NULL,
  adults         smallint NOT NULL DEFAULT 2 CHECK (adults BETWEEN 1 AND 20),
  children       smallint NOT NULL DEFAULT 0 CHECK (children BETWEEN 0 AND 20),
  residency      text NOT NULL DEFAULT 'RESIDENT' CHECK (residency IN ('RESIDENT','NON_RESIDENT')),
  note           text CHECK (note IS NULL OR length(note) <= 500),
  status         text NOT NULL DEFAULT 'WAITING' CHECK (status IN ('WAITING','OFFERED','BOOKED','CLOSED')),
  offered_at     timestamptz,
  offered_by     uuid,
  offer_note     text CHECK (offer_note IS NULL OR length(offer_note) <= 300),
  reservation_id uuid,
  closed_reason  text CHECK (closed_reason IS NULL OR length(closed_reason) <= 300),
  created_by     uuid NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CHECK (departure > arrival AND departure - arrival <= 60),
  CHECK ((status = 'BOOKED') = (reservation_id IS NOT NULL)),
  FOREIGN KEY (tenant_id, guest_id) REFERENCES guest (tenant_id, id),
  FOREIGN KEY (tenant_id, room_type_id) REFERENCES room_type (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id, reservation_id) REFERENCES reservation (tenant_id, property_id, id)
);
CREATE INDEX waitlist_entry_open ON waitlist_entry (tenant_id, property_id, arrival) WHERE status IN ('WAITING','OFFERED');

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['rate_plan_sell_limit','promo_code','inventory_session_hold','waitlist_entry'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO hos_app', t);
  END LOOP;
END $$;
GRANT DELETE ON rate_plan_sell_limit TO hos_app;
