-- Phase 2, work package D4, slice 2 (docs/opera-gap-analysis/03-phase-2-plan.md): housekeeping and transport.
--   Turndown (12.10)       a TURNDOWN task for the rooms in the house, made in the evening from the time the branch sets: every room, or the rooms of VIP guests.
--                          It is a service in an occupied room: it does not make the room dirty, clean or waiting for inspection.
--   PICKUP status (12.25)  where the branch switches it on, a room that only needs a quick touch-up (after a show-round, a short visit) is marked PICKUP,
--                          with a PICKUP task; until that is done the room is not ready for a guest, as a dirty room.
--   Housekeeping charges (12.28)  the extras the manager marks for it (minibar, laundry) can be posted from the housekeeping phone to the bill of the guest
--                          in the room, by those with the new permission housekeeping.post_charge.
--   Transport (14.06)      the branch's drivers, and for each pick-up or drop-off booked as an extra: its driver and whether the trip was done.

ALTER TABLE property
  ADD COLUMN hk_pickup      boolean NOT NULL DEFAULT false,
  ADD COLUMN hk_turndown    text NOT NULL DEFAULT 'OFF' CHECK (hk_turndown IN ('OFF','VIP','ALL')),
  ADD COLUMN hk_turndown_at time NOT NULL DEFAULT '18:00' CHECK (hk_turndown_at BETWEEN '15:00' AND '22:00');

ALTER TABLE room DROP CONSTRAINT room_hk_status_check;
ALTER TABLE room ADD CONSTRAINT room_hk_status_check CHECK (hk_status IN ('CLEAN','DIRTY','CLEANING','INSPECTED','PICKUP'));

ALTER TABLE housekeeping_task DROP CONSTRAINT housekeeping_task_task_type_check;
ALTER TABLE housekeeping_task ADD CONSTRAINT housekeeping_task_task_type_check CHECK (task_type IN ('CHECKOUT_CLEAN','STAYOVER','ARRIVAL_PREP','DEEP_CLEAN','ON_DEMAND','TURNDOWN','PICKUP'));

ALTER TABLE addon ADD COLUMN hk_post boolean NOT NULL DEFAULT false;          -- housekeeping may post it from the phone (minibar, laundry)

CREATE TABLE driver (
  tenant_id    uuid NOT NULL REFERENCES tenant(id),
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id  uuid NOT NULL,
  name         text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 80),
  phone        text CHECK (phone IS NULL OR phone ~ '^\+?[0-9 ()-]{7,20}$'),
  vehicle      text CHECK (vehicle IS NULL OR length(btrim(vehicle)) BETWEEN 2 AND 60),        -- "White Corolla LEA-1234"
  active       boolean NOT NULL DEFAULT true,
  created_by   uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id)
);
CREATE UNIQUE INDEX driver_name_once ON driver (tenant_id, property_id, lower(btrim(name))) WHERE active;

ALTER TABLE stay_extra
  ADD COLUMN driver_id    uuid,
  ADD COLUMN trip_done_at timestamptz,
  ADD COLUMN trip_done_by uuid,
  ADD FOREIGN KEY (tenant_id, driver_id) REFERENCES driver (tenant_id, id),
  ADD CONSTRAINT stay_extra_trip_done CHECK ((trip_done_at IS NULL) = (trip_done_by IS NULL)),
  ADD CONSTRAINT stay_extra_trip_is_transfer CHECK (kind = 'TRANSFER' OR (driver_id IS NULL AND trip_done_at IS NULL));

INSERT INTO permission (key, description) VALUES
  ('housekeeping.post_charge', 'Post minibar and laundry charges from the housekeeping phone to the bill of the guest in the room')
ON CONFLICT (key) DO NOTHING;

ALTER TABLE driver ENABLE ROW LEVEL SECURITY;
ALTER TABLE driver FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON driver USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON driver TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON driver TO hos_app;
