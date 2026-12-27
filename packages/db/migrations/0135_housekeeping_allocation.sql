-- 0135 Phase 1 A8: housekeeping tasks shared out automatically by credits, floor and skill; rooms where housekeeping and the front desk disagree.

-- An attendant's working profile at one property: the task types they do, the floors they are usually on, how many credits make a full shift,
-- and the business date they were last marked on duty (so the supervisor's list for the day stays ticked).
CREATE TABLE housekeeping_attendant (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id   uuid NOT NULL,
  user_id       uuid NOT NULL,
  skills        text[] NOT NULL DEFAULT ARRAY['CHECKOUT_CLEAN','STAYOVER','ARRIVAL_PREP','DEEP_CLEAN','ON_DEMAND'],
  floor_ids     uuid[] NOT NULL DEFAULT '{}',
  max_credits   numeric(5,2) NOT NULL DEFAULT 10 CHECK (max_credits > 0 AND max_credits <= 40),
  on_duty_on    date,
  updated_by    uuid,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, property_id, user_id),
  CHECK (skills <@ ARRAY['CHECKOUT_CLEAN','STAYOVER','ARRIVAL_PREP','DEEP_CLEAN','ON_DEMAND']::text[]),
  FOREIGN KEY (tenant_id, user_id) REFERENCES staff_user (tenant_id, id)
);

-- What housekeeping found in a room (someone staying in it, or nobody), against what the front desk shows at that moment.
-- SLEEP: the desk shows it vacant but it was found in use. SKIP: the desk shows a guest in house but the room was found empty.
CREATE TABLE room_occupancy_check (
  tenant_id        uuid NOT NULL REFERENCES tenant(id),
  id               uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id      uuid NOT NULL,
  room_id          uuid NOT NULL,
  business_date    date NOT NULL,
  found            text NOT NULL CHECK (found IN ('OCCUPIED','VACANT')),
  desk_status      text NOT NULL CHECK (desk_status IN ('OCCUPIED','VACANT')),
  discrepancy      text CHECK (discrepancy IN ('SLEEP','SKIP')),
  note             text,
  checked_by       uuid NOT NULL,
  checked_at       timestamptz NOT NULL DEFAULT now(),
  seq              bigint GENERATED ALWAYS AS IDENTITY,                                     -- breaks ties between looks recorded at the same moment
  resolved_by      uuid,
  resolved_at      timestamptz,
  resolution_note  text,
  PRIMARY KEY (tenant_id, id),
  CHECK (discrepancy IS NULL OR (found = 'OCCUPIED' AND desk_status = 'VACANT' AND discrepancy = 'SLEEP') OR (found = 'VACANT' AND desk_status = 'OCCUPIED' AND discrepancy = 'SKIP')),
  CHECK ((resolved_at IS NULL) = (resolved_by IS NULL)),
  FOREIGN KEY (tenant_id, property_id, room_id) REFERENCES room (tenant_id, property_id, id)
);
CREATE INDEX room_occupancy_check_day ON room_occupancy_check (tenant_id, property_id, business_date, room_id, checked_at DESC, seq DESC);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['housekeeping_attendant','room_occupancy_check'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO hos_app', t);
  END LOOP;
END $$;
