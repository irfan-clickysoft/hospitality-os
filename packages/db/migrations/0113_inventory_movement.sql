-- 0113 Every change to a night's room count, with what it was for. The counters in inventory_day stay the authority; this says how they got there
-- ("why did 28 December drop to zero?") and shows a change that went round the inventory service: day_version is the counter row's version after the
-- change, so the newest movement of a night must carry the night's current version.
CREATE TABLE inventory_movement (
  tenant_id        uuid NOT NULL,
  property_id      uuid NOT NULL,
  room_type_id     uuid NOT NULL,
  business_date    date NOT NULL,
  day_version      integer NOT NULL,
  delta_physical   integer NOT NULL DEFAULT 0,
  delta_ooo        integer NOT NULL DEFAULT 0,
  delta_oos        integer NOT NULL DEFAULT 0,
  delta_blocked    integer NOT NULL DEFAULT 0,
  delta_reserved   integer NOT NULL DEFAULT 0,
  delta_held       integer NOT NULL DEFAULT 0,
  delta_overbook   integer NOT NULL DEFAULT 0,
  after_available  integer NOT NULL,                 -- rooms left to sell after the change (below zero: oversold)
  cause            text NOT NULL CHECK (cause IN ('RESERVE','RELEASE','HOLD','RELEASE_HOLD','BLOCK','UNBLOCK','OOO','OOS','PHYSICAL','OVERBOOK')),
  ref_type         text CHECK (ref_type IN ('reservation','group','room_block')),
  ref_id           uuid,
  actor_id         uuid,                             -- none: done by the system
  txid             bigint NOT NULL DEFAULT txid_current(),
  at               timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, property_id, room_type_id, business_date, day_version),
  FOREIGN KEY (tenant_id, property_id, room_type_id) REFERENCES room_type (tenant_id, property_id, id),
  CHECK ((ref_type IS NULL) = (ref_id IS NULL))
);
CREATE TRIGGER inventory_movement_append_only BEFORE UPDATE OR DELETE ON inventory_movement FOR EACH ROW EXECUTE FUNCTION prevent_mutation();
CREATE TRIGGER inventory_movement_no_truncate BEFORE TRUNCATE ON inventory_movement FOR EACH STATEMENT EXECUTE FUNCTION prevent_mutation();
ALTER TABLE inventory_movement ENABLE ROW LEVEL SECURITY; ALTER TABLE inventory_movement FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON inventory_movement USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON inventory_movement TO hos_admin;
GRANT SELECT, INSERT ON inventory_movement TO hos_app;
