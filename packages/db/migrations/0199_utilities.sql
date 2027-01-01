-- 0199 Utilities (Phase 3 G3): each branch lists its meters (electricity, gas, water, the generator's diesel), readings are entered daily, weekly or
-- monthly, and a report shows what was used and what it cost per occupied room by month. A meter is read in one of two ways: the number on the meter
-- (what was used is the difference between two readings), or an amount each time (litres of diesel put in the generator, a tanker of water).
-- A reading is never changed or deleted: a wrong one is voided with a reason and the right one entered. The month's bill can be typed in beside the
-- readings, and is then the month's cost; until then the cost is an estimate from the price of one unit.
INSERT INTO permission (key, description) VALUES
 ('utility.view', 'See a branch''s meters, their readings and the report of use and cost'),
 ('utility.record', 'Enter a meter reading, and void a wrong one with a reason'),
 ('utility.setup', 'Set a branch''s meters and the price of a unit, and enter a month''s bill')
ON CONFLICT (key) DO NOTHING;

CREATE TABLE utility_meter (
  tenant_id    uuid NOT NULL,
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id  uuid NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('ELECTRICITY','GAS','WATER','DIESEL','OTHER')),
  name         text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 60),             -- main meter, generator, kitchen gas
  unit         text NOT NULL CHECK (length(btrim(unit)) BETWEEN 1 AND 12),             -- kWh, litres, m3: as the meter or the bill says
  mode         text NOT NULL CHECK (mode IN ('READING','AMOUNT')),                     -- the number on the meter, or an amount each time
  read_every   text NOT NULL DEFAULT 'DAY' CHECK (read_every IN ('DAY','WEEK','MONTH')),
  rate_minor   bigint CHECK (rate_minor IS NULL OR rate_minor > 0),                    -- what one unit costs, for the estimate; empty: no estimate
  jump_pct     integer NOT NULL DEFAULT 50 CHECK (jump_pct BETWEEN 10 AND 500),        -- how far over its usual use a day is before it is called a jump
  meter_no     text CHECK (meter_no IS NULL OR length(btrim(meter_no)) BETWEEN 1 AND 40),  -- the number on the meter or on its bill
  active       boolean NOT NULL DEFAULT true,
  created_by   uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_by   uuid,
  updated_at   timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id)
);
CREATE UNIQUE INDEX utility_meter_name_uq ON utility_meter (tenant_id, property_id, lower(btrim(name)));

CREATE TABLE utility_reading (
  tenant_id    uuid NOT NULL,
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id  uuid NOT NULL,
  meter_id     uuid NOT NULL,
  mode         text NOT NULL CHECK (mode IN ('READING','AMOUNT')),                     -- the meter's, copied: it decides what `value` means
  read_on      date NOT NULL,
  value        numeric(14,3) NOT NULL CHECK (value >= 0),                              -- the number on the meter, or the amount this time
  restart      boolean NOT NULL DEFAULT false,                                         -- the meter was replaced or went back to zero: counting starts again here
  rate_minor   bigint CHECK (rate_minor IS NULL OR rate_minor > 0),                    -- the price of one unit on the day it was entered
  cost_minor   bigint CHECK (cost_minor IS NULL OR cost_minor >= 0),                   -- an amount's own cost, when it was typed (a tanker, a fill of diesel)
  note         text CHECK (note IS NULL OR length(note) <= 300),
  entered_by   uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  voided_at    timestamptz,
  voided_by    uuid,
  void_reason  text CHECK (void_reason IS NULL OR length(btrim(void_reason)) BETWEEN 3 AND 300),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, meter_id) REFERENCES utility_meter (tenant_id, id),
  CHECK ((voided_at IS NULL) = (voided_by IS NULL) AND (voided_at IS NULL) = (void_reason IS NULL)),
  CHECK (mode = 'READING' OR (NOT restart AND value > 0)),                             -- an amount is more than nothing, and has nothing to restart
  CHECK (mode = 'AMOUNT' OR cost_minor IS NULL)                                        -- a meter's number has no cost of its own
);
-- one reading of a meter's number a day; a wrong one is voided before the right one is entered
CREATE UNIQUE INDEX utility_reading_day_uq ON utility_reading (tenant_id, meter_id, read_on) WHERE voided_at IS NULL AND mode = 'READING';
CREATE INDEX utility_reading_meter_idx ON utility_reading (tenant_id, meter_id, read_on, created_at);

-- A reading is a record of what was seen: it can be voided once, with a reason, and nothing else about it changes.
CREATE FUNCTION utility_reading_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'a meter reading cannot be deleted: void it with a reason'; END IF;
  IF OLD.voided_at IS NOT NULL THEN RAISE EXCEPTION 'a voided meter reading cannot be changed'; END IF;
  IF NEW.voided_at IS NULL OR (to_jsonb(NEW) - 'voided_at' - 'voided_by' - 'void_reason') IS DISTINCT FROM (to_jsonb(OLD) - 'voided_at' - 'voided_by' - 'void_reason')
    THEN RAISE EXCEPTION 'a meter reading cannot be changed: void it with a reason and enter the right one'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER utility_reading_fixed BEFORE UPDATE OR DELETE ON utility_reading FOR EACH ROW EXECUTE FUNCTION utility_reading_guard();

CREATE TABLE utility_bill (
  tenant_id     uuid NOT NULL,
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id   uuid NOT NULL,
  meter_id      uuid NOT NULL,
  month         date NOT NULL CHECK (extract(day FROM month) = 1),                     -- the month the bill is for
  amount_minor  bigint NOT NULL CHECK (amount_minor > 0),
  units         numeric(14,3) CHECK (units IS NULL OR units >= 0),                     -- what the bill says was used, to set beside the readings
  ref           text CHECK (ref IS NULL OR length(btrim(ref)) BETWEEN 1 AND 60),
  entered_by    uuid NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_by    uuid,
  updated_at    timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, meter_id) REFERENCES utility_meter (tenant_id, id),
  UNIQUE (tenant_id, meter_id, month)
);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['utility_meter','utility_reading','utility_bill'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON utility_meter, utility_reading TO hos_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON utility_bill TO hos_app;                       -- a bill typed against the wrong month is taken out; the audit log keeps it
