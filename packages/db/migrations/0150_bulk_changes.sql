-- 0150 Many bookings at once (Phase 2 D4 slice 4: 04.29 mass booking updates, 15.30 batch processing).
-- From the bookings list a person picks up to 100 bookings and makes one change to all of them: a note, the market segment, the price of the nights to come,
-- cancelling; or, for the money side, asks each guest for a deposit, posts one charge to each guest in the house, or asks the payment company what became of
-- each payment a guest has begun. Each booking is changed through the same path as when it is changed alone, with its own history and audit entries, and
-- one that cannot be changed is listed with the reason; the others go ahead. The run itself is kept: what was asked, by whom, and what became of each booking.

CREATE TABLE bulk_run (
  tenant_id    uuid NOT NULL REFERENCES tenant(id),
  id           uuid NOT NULL,                                                       -- chosen by the screen, so a run sent twice (a double click, a lost answer) is done once
  property_id  uuid NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('NOTE','SEGMENT','PRICE','CANCEL','DEPOSIT','CHARGE','CHECK_PAYMENTS')),
  params       jsonb NOT NULL CHECK (jsonb_typeof(params) = 'object'),
  asked        integer NOT NULL CHECK (asked BETWEEN 1 AND 100),                    -- bookings picked
  done         integer NOT NULL DEFAULT 0 CHECK (done >= 0),
  failed       integer NOT NULL DEFAULT 0 CHECK (failed >= 0),
  -- one entry per booking: { reservationId, lineId, confirmationNo, guest, ok, code?, message?, detail? }
  results      jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(results) = 'array'),
  status       text NOT NULL DEFAULT 'RUNNING' CHECK (status IN ('RUNNING','DONE')),
  created_by   uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  CHECK ((status = 'DONE') = (finished_at IS NOT NULL)),
  CHECK (done + failed <= asked)
);
CREATE INDEX bulk_run_recent ON bulk_run (tenant_id, property_id, created_at DESC);

ALTER TABLE bulk_run ENABLE ROW LEVEL SECURITY;
ALTER TABLE bulk_run FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON bulk_run USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON bulk_run TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON bulk_run TO hos_app;

INSERT INTO permission (key, description) VALUES
  ('reservation.bulk_change', 'Change many bookings at once from the bookings list, and ask for deposits, post a charge or check payments for many bookings in one go (each change still needs its own right)')
ON CONFLICT (key) DO NOTHING;
