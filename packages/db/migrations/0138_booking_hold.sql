-- 0138 The booking page's hold (docs/booking-page.md, step 2). While a visitor fills in their details, the rooms they chose are held for a few
-- minutes (15 to begin with): the room count falls at the hold, and comes back when the hold ends. The visitor has no account; the hold is theirs
-- by a long random token, of which only the hash is kept. The visitor is kept only as a keyed hash of their address, for the limits.
CREATE TABLE booking_hold (
  tenant_id       uuid NOT NULL REFERENCES tenant(id),
  id              uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id     uuid NOT NULL,
  token_hash      text NOT NULL UNIQUE,                    -- sha256 of the token, hex
  status          text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','CONVERTED','EXPIRED','RELEASED')),
  expires_at      timestamptz NOT NULL,
  visitor         text NOT NULL,                           -- keyed hash of the visitor's address: up to 3 open holds each
  currency        char(3) NOT NULL,
  reservation_id  uuid,                                    -- the booking it became (step 3)
  created_at      timestamptz NOT NULL DEFAULT now(),
  ended_at        timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, reservation_id) REFERENCES reservation (tenant_id, id),
  CHECK ((status = 'ACTIVE') = (ended_at IS NULL)),
  CHECK (status <> 'CONVERTED' OR reservation_id IS NOT NULL)
);
CREATE INDEX booking_hold_due ON booking_hold (expires_at) WHERE status = 'ACTIVE';
CREATE INDEX booking_hold_visitor ON booking_hold (tenant_id, visitor) WHERE status = 'ACTIVE';

-- One room of a hold, as its price token gave it: what was priced, for whom, and at what price. The booking prices it again.
CREATE TABLE booking_hold_line (
  tenant_id       uuid NOT NULL REFERENCES tenant(id),
  hold_id         uuid NOT NULL,
  line_no         smallint NOT NULL CHECK (line_no BETWEEN 1 AND 10),
  property_id     uuid NOT NULL,
  room_type_id    uuid NOT NULL,
  rate_plan_id    uuid NOT NULL,
  arrival         date NOT NULL,
  departure       date NOT NULL,
  adults          smallint NOT NULL CHECK (adults >= 1),
  children        smallint NOT NULL DEFAULT 0 CHECK (children >= 0),
  residency       text NOT NULL CHECK (residency IN ('RESIDENT','NON_RESIDENT')),
  subtotal_minor  bigint NOT NULL CHECK (subtotal_minor >= 0),
  deposit_minor   bigint NOT NULL CHECK (deposit_minor >= 0),
  nights_hash     text NOT NULL,
  PRIMARY KEY (tenant_id, hold_id, line_no),
  FOREIGN KEY (tenant_id, hold_id) REFERENCES booking_hold (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, room_type_id) REFERENCES room_type (tenant_id, id),
  FOREIGN KEY (tenant_id, rate_plan_id) REFERENCES rate_plan (tenant_id, id),
  CHECK (departure > arrival)
);
CREATE INDEX booking_hold_line_nights ON booking_hold_line (tenant_id, property_id, room_type_id, arrival, departure);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['booking_hold','booking_hold_line'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO hos_app', t);
  END LOOP;
END $$;

-- The room ledger says what each change was for: a web hold is a new kind of reference. NOT VALID, then VALIDATE: the ledger is long, and
-- checking it this way does not stop room counts being written meanwhile.
ALTER TABLE inventory_movement DROP CONSTRAINT inventory_movement_ref_type_check;
ALTER TABLE inventory_movement ADD CONSTRAINT inventory_movement_ref_type_check CHECK (ref_type IN ('reservation','group','room_block','session_hold','booking_hold')) NOT VALID;
ALTER TABLE inventory_movement VALIDATE CONSTRAINT inventory_movement_ref_type_check;
