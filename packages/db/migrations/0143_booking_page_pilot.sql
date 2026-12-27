-- 0143 The booking page, step 9: the pilot's figures (docs/booking-page.md, docs/booking-page-pilot.md).
-- How many people searched each day, beside how many searches there were: the share of visitors who book is a pilot figure (I §I.7).

ALTER TABLE booking_page_day ADD COLUMN visitors integer NOT NULL DEFAULT 0 CHECK (visitors >= 0);
COMMENT ON COLUMN booking_page_day.visitors IS 'Visitors who searched with dates that day, each counted once: by the random name their browser gives itself for the day, or else by their address.';

-- Who has already been counted today. Only a keyed hash, which changes each day and cannot be turned back into an address or a name,
-- nor matched across days, branches or businesses. Deleted after two days (the platform job).
CREATE TABLE booking_page_seen (
  tenant_id    uuid NOT NULL REFERENCES tenant(id),
  property_id  uuid NOT NULL,
  day          date NOT NULL,
  visitor      text NOT NULL,
  PRIMARY KEY (tenant_id, property_id, day, visitor),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id)
);
CREATE INDEX booking_page_seen_day ON booking_page_seen (day);
ALTER TABLE booking_page_seen ENABLE ROW LEVEL SECURITY;
ALTER TABLE booking_page_seen FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON booking_page_seen USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON booking_page_seen TO hos_admin;
GRANT SELECT, INSERT ON booking_page_seen TO hos_app;

-- The pilot's figures read a branch's holds by the day they were made.
CREATE INDEX booking_hold_property_made ON booking_hold (tenant_id, property_id, created_at);
