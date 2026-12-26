-- 0127 Phase 1, work package A1 (docs/opera-gap-analysis/01-phase-1-plan.md).
-- Market segments: each business keeps its own list. It starts with a standard one, and a manager can rename, add or switch off segments,
-- never delete them, so reports keep their names. Every new booking gets a segment: the one the desk chose, or one filled in from its source,
-- company or group. Booking alerts: a note on a booking that pops up at check-in or at check-out until someone marks it done.

CREATE TABLE market_segment (
  tenant_id   uuid NOT NULL REFERENCES tenant(id),
  code        text NOT NULL CHECK (code ~ '^[A-Z][A-Z0-9_]{1,29}$'),
  name        text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 60),
  name_ur     text CHECK (name_ur IS NULL OR length(btrim(name_ur)) BETWEEN 1 AND 60),
  active      boolean NOT NULL DEFAULT true,
  sort_order  integer NOT NULL DEFAULT 100 CHECK (sort_order BETWEEN 0 AND 10000),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, code)
);
CREATE UNIQUE INDEX market_segment_name_uq ON market_segment (tenant_id, lower(btrim(name)));
ALTER TABLE market_segment ENABLE ROW LEVEL SECURITY; ALTER TABLE market_segment FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON market_segment USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON market_segment TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON market_segment TO hos_app;

-- The standard list for every business that exists now (new ones get it when they are created).
INSERT INTO market_segment (tenant_id, code, name, name_ur, sort_order)
SELECT t.id, s.code, s.name, s.name_ur, s.sort_order FROM tenant t CROSS JOIN (VALUES
  ('LEISURE', 'Individual / leisure', 'انفرادی / سیاحت', 10),
  ('CORPORATE', 'Corporate', 'کارپوریٹ', 20),
  ('GOVERNMENT', 'Government', 'سرکاری', 30),
  ('GROUP', 'Group', 'گروپ', 40),
  ('OTA', 'Online travel agency', 'آن لائن ٹریول ایجنسی', 50),
  ('TRAVEL_AGENT', 'Travel agent', 'ٹریول ایجنٹ', 60),
  ('LONG_STAY', 'Long stay', 'طویل قیام', 70),
  ('COMPLIMENTARY', 'Complimentary or house use', 'مفت یا ہوٹل کا اپنا استعمال', 80)
) AS s(code, name, name_ur, sort_order)
ON CONFLICT DO NOTHING;

-- A booking's segment is one of its business's segments. Bookings made before this keep whatever they had (NOT VALID): only new values are checked.
ALTER TABLE reservation ADD CONSTRAINT reservation_market_segment_fk FOREIGN KEY (tenant_id, market_segment) REFERENCES market_segment (tenant_id, code) NOT VALID;

CREATE TABLE reservation_alert (
  tenant_id       uuid NOT NULL REFERENCES tenant(id),
  id              uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id     uuid NOT NULL,
  reservation_id  uuid NOT NULL,
  moment          text NOT NULL CHECK (moment IN ('CHECK_IN','CHECK_OUT')),   -- when it pops up
  message         text NOT NULL CHECK (length(btrim(message)) BETWEEN 2 AND 500),
  created_by      uuid NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  done_by         uuid,                                                      -- whoever saw it and dealt with it
  done_at         timestamptz,
  removed_by      uuid,                                                      -- taken off without being done (no longer needed, or added by mistake)
  removed_at      timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id, reservation_id) REFERENCES reservation (tenant_id, property_id, id),
  CHECK ((done_at IS NULL) = (done_by IS NULL)),
  CHECK ((removed_at IS NULL) = (removed_by IS NULL)),
  CHECK (done_at IS NULL OR removed_at IS NULL)
);
CREATE INDEX reservation_alert_open_idx ON reservation_alert (tenant_id, reservation_id) WHERE done_at IS NULL AND removed_at IS NULL;
ALTER TABLE reservation_alert ENABLE ROW LEVEL SECURITY; ALTER TABLE reservation_alert FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON reservation_alert USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON reservation_alert TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON reservation_alert TO hos_app;
