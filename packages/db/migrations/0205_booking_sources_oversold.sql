-- 0205 Booking sources and oversold nights (Phase 1 B1, docs/opera-gap-analysis/01-phase-1-plan.md: register 04.17, 11.14, 05.09).
--   booking_source      the places bookings come from that a business adds to the built-in list (Expedia, Trip.com, Instagram), each counted in reports as one of the
--                       built-in sources; and the built-in ones it does not use. Empty for a hotel that is content with the built-in list.
--   guest_walk          a guest moved to another hotel because this one was oversold: where to, for which nights, what it cost, who was told.
--   oversold_note       an oversold night someone has looked at and left as it is, and why.

CREATE TABLE booking_source (
  tenant_id       uuid NOT NULL REFERENCES tenant(id),
  code            text NOT NULL CHECK (code ~ '^[A-Z][A-Z0-9_]{1,39}$'),        -- what a booking keeps: OTA_… for an online travel agency, DIRECT_… for the rest
  name            text CHECK (name IS NULL OR length(btrim(name)) BETWEEN 2 AND 60),   -- none: a built-in source, which has its name already
  name_ur         text CHECK (name_ur IS NULL OR length(name_ur) BETWEEN 1 AND 60),
  reports_as      text CHECK (reports_as IN ('OTA_OTHER','PHONE','WHATSAPP','WEBSITE','OTHER')),
  active          boolean NOT NULL DEFAULT true,
  created_by      uuid NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, code),
  CHECK ((name IS NULL) = (reports_as IS NULL)),
  CHECK (name IS NULL OR (left(code, 4) = 'OTA_') = (reports_as = 'OTA_OTHER'))
);
CREATE UNIQUE INDEX booking_source_name_uq ON booking_source (tenant_id, lower(btrim(name))) WHERE name IS NOT NULL;

-- A source is a built-in one, or one on the business's list.
CREATE FUNCTION booking_source_known() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.source IN ('WALK_IN','PHONE','WHATSAPP','WEBSITE','OTA_BOOKING_COM','OTA_AIRBNB','OTA_AGODA','OTA_OTHER','CORPORATE','TRAVEL_AGENT','CRS','OTHER')
    OR EXISTS (SELECT 1 FROM booking_source s WHERE s.tenant_id = NEW.tenant_id AND s.code = NEW.source AND s.name IS NOT NULL) THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'booking source % is not on the list', NEW.source USING ERRCODE = '23514', CONSTRAINT = 'booking_source_known';
END $$;
ALTER TABLE reservation DROP CONSTRAINT reservation_source_check;
ALTER TABLE source_commission DROP CONSTRAINT source_commission_source_check;
ALTER TABLE ota_receivable DROP CONSTRAINT ota_receivable_source_check;
ALTER TABLE channel_payment_profile DROP CONSTRAINT channel_payment_profile_source_check;
ALTER TABLE ota_receivable ADD CONSTRAINT ota_receivable_source_check CHECK (left(source, 4) = 'OTA_');
ALTER TABLE channel_payment_profile ADD CONSTRAINT channel_payment_profile_source_check CHECK (left(source, 4) = 'OTA_');
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['reservation','source_commission','commission_rate','ota_receivable','channel_payment_profile'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE INSERT OR UPDATE OF source ON %I FOR EACH ROW EXECUTE FUNCTION booking_source_known()', t || '_source_known', t);
  END LOOP;
END $$;

CREATE TABLE guest_walk (
  tenant_id         uuid NOT NULL REFERENCES tenant(id),
  id                uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id       uuid NOT NULL,
  reservation_id    uuid NOT NULL,
  line_ids          uuid[] NOT NULL CHECK (cardinality(line_ids) BETWEEN 1 AND 10),      -- the rooms of the booking that moved
  from_date         date NOT NULL,
  to_date           date NOT NULL,                                              -- the day they leave the other hotel, or come back here
  comes_back        boolean NOT NULL DEFAULT false,
  hotel_name        text NOT NULL CHECK (length(btrim(hotel_name)) BETWEEN 2 AND 120),
  hotel_phone       text CHECK (hotel_phone IS NULL OR length(hotel_phone) BETWEEN 3 AND 30),
  hotel_reference   text CHECK (hotel_reference IS NULL OR length(hotel_reference) BETWEEN 1 AND 80),
  guest_told        text NOT NULL DEFAULT 'NOT_YET' CHECK (guest_told IN ('NOT_YET','CALL','AT_DESK','MESSAGE')),
  ota_told          boolean,                                                    -- only for a booking from an online travel agency
  reason            text NOT NULL CHECK (length(btrim(reason)) BETWEEN 3 AND 500),
  currency          char(3) NOT NULL,
  price_minor       bigint NOT NULL DEFAULT 0 CHECK (price_minor >= 0),         -- what this hotel pays on top of what the guest agreed to pay
  transport_minor   bigint NOT NULL DEFAULT 0 CHECK (transport_minor >= 0),
  goodwill_minor    bigint NOT NULL DEFAULT 0 CHECK (goodwill_minor >= 0),
  created_by        uuid NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_by        uuid,
  updated_at        timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id, reservation_id) REFERENCES reservation (tenant_id, property_id, id),
  CHECK (to_date > from_date)
);
CREATE INDEX guest_walk_prop_idx ON guest_walk (tenant_id, property_id, from_date);
CREATE INDEX guest_walk_res_idx ON guest_walk (tenant_id, reservation_id);

CREATE TABLE oversold_note (
  tenant_id       uuid NOT NULL REFERENCES tenant(id),
  property_id     uuid NOT NULL,
  room_type_id    uuid NOT NULL,
  business_date   date NOT NULL,
  short           integer NOT NULL CHECK (short > 0),                           -- how many rooms short it was then: shorter still, it is asked again
  reason          text NOT NULL CHECK (length(btrim(reason)) BETWEEN 3 AND 300),
  noted_by        uuid NOT NULL,
  noted_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, property_id, room_type_id, business_date),
  FOREIGN KEY (tenant_id, room_type_id) REFERENCES room_type (tenant_id, id)
);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['booking_source','guest_walk','oversold_note'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t); EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO hos_app', t);
  END LOOP;
END $$;
