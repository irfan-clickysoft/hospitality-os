-- 0146 Commission agents (Phase 2, D5, first part): people or firms who bring guests for a share. One list for the whole business; each agent has their own terms:
-- a percentage, a fixed amount per booking, or a fixed amount per room per night. A booking keeps the terms its agent had when put on it, so a later change never touches it.
CREATE TABLE booking_agent (
  tenant_id    uuid NOT NULL REFERENCES tenant(id),
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  name         text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 120),
  phone        text,
  note         text,
  kind         text NOT NULL CHECK (kind IN ('PERCENT','PER_BOOKING','PER_NIGHT')),
  pct          numeric(5,2) CHECK (pct > 0 AND pct <= 100),
  amount_minor bigint CHECK (amount_minor > 0),
  currency     text NOT NULL DEFAULT 'PKR',                  -- of the fixed amount
  base         text NOT NULL DEFAULT 'ROOM' CHECK (base IN ('ROOM','ROOM_EXTRAS')),   -- what a percentage is taken of, before tax
  active       boolean NOT NULL DEFAULT true,                -- never deleted: old bookings and payments keep the name
  created_by   uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CHECK ((kind = 'PERCENT') = (pct IS NOT NULL)),
  CHECK ((kind <> 'PERCENT') = (amount_minor IS NOT NULL))
);
CREATE UNIQUE INDEX booking_agent_name_uq ON booking_agent (tenant_id, lower(btrim(name)));

CREATE TABLE reservation_agent (
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  reservation_id uuid NOT NULL,
  property_id    uuid NOT NULL,
  agent_id       uuid NOT NULL,
  kind           text NOT NULL CHECK (kind IN ('PERCENT','PER_BOOKING','PER_NIGHT')),
  pct            numeric(5,2),
  amount_minor   bigint,
  base           text NOT NULL CHECK (base IN ('ROOM','ROOM_EXTRAS')),
  set_by         uuid,
  set_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, reservation_id),
  FOREIGN KEY (tenant_id, property_id, reservation_id) REFERENCES reservation (tenant_id, property_id, id),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES booking_agent (tenant_id, id),
  CHECK ((kind = 'PERCENT') = (pct IS NOT NULL)),
  CHECK ((kind <> 'PERCENT') = (amount_minor IS NOT NULL))
);
CREATE INDEX reservation_agent_agent_idx ON reservation_agent (tenant_id, agent_id);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['booking_agent','reservation_agent'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON booking_agent TO hos_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON reservation_agent TO hos_app;

-- An accrual says which agent it is for and how it was worked out. For a fixed amount, pct is 0 and rate_minor is the amount agreed.
ALTER TABLE commission_accrual ADD COLUMN agent_id uuid;
ALTER TABLE commission_accrual ADD COLUMN kind text NOT NULL DEFAULT 'PERCENT' CHECK (kind IN ('PERCENT','PER_BOOKING','PER_NIGHT'));
ALTER TABLE commission_accrual ADD COLUMN rate_minor bigint;
ALTER TABLE commission_accrual ADD CONSTRAINT commission_accrual_agent_fk FOREIGN KEY (tenant_id, agent_id) REFERENCES booking_agent (tenant_id, id);
ALTER TABLE commission_accrual ADD CONSTRAINT commission_accrual_rate_check CHECK ((kind = 'PERCENT') = (rate_minor IS NULL));
CREATE INDEX commission_accrual_agent_idx ON commission_accrual (tenant_id, agent_id) WHERE agent_id IS NOT NULL;
-- a booking of several rooms pays its per-booking amount once, with the first room that checks out
CREATE UNIQUE INDEX commission_accrual_booking_uq ON commission_accrual (tenant_id, reservation_id) WHERE kind = 'PER_BOOKING';
