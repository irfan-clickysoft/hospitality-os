-- 0137 Each branch's own booking page, where a guest who has no booking yet finds the branch and books (docs/booking-page.md, step 1).
-- One row of settings per branch. A branch without a row has its page OFF: nothing about it is shown to the public until a manager turns it ON.
-- The founder's defaults of 26 December 2026 are the column defaults: 15-minute holds, pay at hotel or bank transfer within 24 hours
-- (only for arrivals at least 2 days away), same-day bookings until 18:00, up to 3 rooms and 30 nights in one booking.
INSERT INTO permission (key, description) VALUES
 ('booking_page.manage', 'Turn a branch''s public booking page on or off, and choose what it offers: prices, ways to pay, hold time and limits')
ON CONFLICT (key) DO NOTHING;

CREATE TABLE booking_page (
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  property_id        uuid NOT NULL,
  -- OFF: not public. TEST: not public yet (a preview link for staff comes with the manager's screen). ON: public. PAUSED: was ON, not public for now.
  state              text NOT NULL DEFAULT 'OFF' CHECK (state IN ('OFF','TEST','ON','PAUSED')),
  hidden_plan_ids    uuid[] NOT NULL DEFAULT '{}',          -- public prices left off the page; every other public price is shown, new ones included
  hold_minutes       integer NOT NULL DEFAULT 15 CHECK (hold_minutes BETWEEN 5 AND 30),
  pay_at_hotel       boolean NOT NULL DEFAULT true,
  bank_transfer      boolean NOT NULL DEFAULT true,
  transfer_hours     integer NOT NULL DEFAULT 24 CHECK (transfer_hours BETWEEN 2 AND 72),     -- the guest pays within this many hours of booking
  transfer_min_days  integer NOT NULL DEFAULT 2 CHECK (transfer_min_days BETWEEN 1 AND 30),   -- transfer offered only when arrival is at least this many days away
  same_day_until     time DEFAULT '18:00',                  -- bookings for tonight close at this hour, hotel time; NULL: none online
  max_rooms          integer NOT NULL DEFAULT 3 CHECK (max_rooms BETWEEN 1 AND 10),
  max_nights         integer NOT NULL DEFAULT 30 CHECK (max_nights BETWEEN 1 AND 60),
  welcome            text CHECK (welcome IS NULL OR length(welcome) <= 600),
  welcome_ur         text CHECK (welcome_ur IS NULL OR length(welcome_ur) <= 600),
  direct_benefit     text CHECK (direct_benefit IS NULL OR length(direct_benefit) <= 160),          -- one line on what booking direct gives (founder decision N-13)
  direct_benefit_ur  text CHECK (direct_benefit_ur IS NULL OR length(direct_benefit_ur) <= 160),
  version            integer NOT NULL DEFAULT 1,
  updated_by         uuid,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, property_id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  CHECK (pay_at_hotel OR bank_transfer)
);

-- How many searches each page had on a day (the branch's calendar date), and how many found nothing to book.
-- Counted instead of a "turned away" row per search, which public traffic would flood. Feeds "booking page conversion" (I §I.7).
CREATE TABLE booking_page_day (
  tenant_id    uuid NOT NULL REFERENCES tenant(id),
  property_id  uuid NOT NULL,
  day          date NOT NULL,
  searches     integer NOT NULL DEFAULT 0 CHECK (searches >= 0),
  sold_out     integer NOT NULL DEFAULT 0 CHECK (sold_out >= 0),
  PRIMARY KEY (tenant_id, property_id, day),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id)
);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['booking_page','booking_page_day'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO hos_app', t);
  END LOOP;
END $$;
