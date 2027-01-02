-- 0204 Front desk extras (Phase 3 track J, docs/opera-gap-analysis/04-phase-3-plan.md):
--   booking_call              calls on a booking: who, when and what was agreed (04.31). A call back asked of the voice agent can be put on its booking.
--   reservation_series        a booking repeated every so many weeks (04.09). Each stay is a booking of its own; the series only says they belong together.
--   auto_checkout_setting     a branch where guests are checked out by themselves at a set time, once their bill is settled (06.27). Off unless switched on.
--   auto_checkout_result      what became of each booking leaving that day: checked out, or left to the desk and why.

CREATE TABLE booking_call (
  tenant_id       uuid NOT NULL REFERENCES tenant(id),
  id              uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id     uuid NOT NULL,
  reservation_id  uuid NOT NULL,
  direction       text NOT NULL CHECK (direction IN ('IN','OUT')),
  with_name       text NOT NULL CHECK (length(btrim(with_name)) BETWEEN 1 AND 120),
  phone           text CHECK (phone IS NULL OR length(phone) BETWEEN 3 AND 30),
  called_at       timestamptz NOT NULL,
  answered        boolean NOT NULL DEFAULT true,                              -- false: nobody picked up
  note            text NOT NULL CHECK (length(btrim(note)) BETWEEN 2 AND 1100), -- what was said and agreed
  callback_id     uuid,                                                       -- the call back it answered
  created_by      uuid NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  removed_by      uuid,
  removed_at      timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id, reservation_id) REFERENCES reservation (tenant_id, property_id, id),
  FOREIGN KEY (tenant_id, callback_id) REFERENCES callback_request (tenant_id, id),
  CHECK ((removed_at IS NULL) = (removed_by IS NULL))
);
CREATE INDEX booking_call_res_idx ON booking_call (tenant_id, reservation_id, called_at);
CREATE UNIQUE INDEX booking_call_callback_uq ON booking_call (tenant_id, callback_id) WHERE removed_at IS NULL;

ALTER TABLE callback_request ADD COLUMN reservation_id uuid;
ALTER TABLE callback_request ADD CONSTRAINT callback_request_reservation_fk FOREIGN KEY (tenant_id, property_id, reservation_id) REFERENCES reservation (tenant_id, property_id, id);

CREATE TABLE reservation_series (
  tenant_id       uuid NOT NULL REFERENCES tenant(id),
  id              uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id     uuid NOT NULL,
  first_id        uuid NOT NULL,                                              -- the booking that was repeated first
  created_by      uuid NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, property_id, id),
  FOREIGN KEY (tenant_id, property_id, first_id) REFERENCES reservation (tenant_id, property_id, id)
);
ALTER TABLE reservation ADD COLUMN series_id uuid;
ALTER TABLE reservation ADD COLUMN series_date date;                          -- the arrival the pattern gave it: stays when the booking itself is moved
ALTER TABLE reservation ADD COLUMN no_auto_check_out boolean NOT NULL DEFAULT false;   -- the desk checks this guest out itself
ALTER TABLE reservation ADD CONSTRAINT reservation_series_fk FOREIGN KEY (tenant_id, property_id, series_id) REFERENCES reservation_series (tenant_id, property_id, id);
ALTER TABLE reservation ADD CONSTRAINT reservation_series_date_check CHECK ((series_id IS NULL) = (series_date IS NULL));
CREATE INDEX reservation_series_idx ON reservation (tenant_id, series_id, series_date) WHERE series_id IS NOT NULL;

CREATE TABLE auto_checkout_setting (
  tenant_id       uuid NOT NULL REFERENCES tenant(id),
  property_id     uuid NOT NULL,
  active          boolean NOT NULL DEFAULT false,
  run_time        time NOT NULL,                                              -- on the branch's own clock, never before its check-out time
  set_by          uuid NOT NULL,
  set_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, property_id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id)
);

CREATE TABLE auto_checkout_result (
  tenant_id       uuid NOT NULL REFERENCES tenant(id),
  property_id     uuid NOT NULL,
  reservation_id  uuid NOT NULL,
  day             date NOT NULL,                                              -- the day of departure by the calendar
  done            boolean NOT NULL,
  reason          text,                                                       -- the code of the refusal, when it was left to the desk
  message         text CHECK (message IS NULL OR length(message) <= 500),
  rooms           text NOT NULL,
  at              timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, reservation_id, day),
  FOREIGN KEY (tenant_id, property_id, reservation_id) REFERENCES reservation (tenant_id, property_id, id),
  CHECK (done = (reason IS NULL))
);
CREATE INDEX auto_checkout_result_day_idx ON auto_checkout_result (tenant_id, property_id, day);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['booking_call','reservation_series','auto_checkout_setting','auto_checkout_result'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON booking_call, auto_checkout_setting, reservation_series TO hos_app;              -- the series row is locked while a date is booked
GRANT SELECT, INSERT ON auto_checkout_result TO hos_app;
