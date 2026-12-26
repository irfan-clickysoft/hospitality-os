-- 0125 Late arrivals the night audit holds. A guaranteed guest who said they will come after the audit (a late-arrival time recorded in Revenue Protect)
-- is not marked a no-show: the audit keeps their room and charges that night on the night itself, so the day's figures show the room sold.
-- If the guest has not come by the next audit, that night is taken off and the no-show fee charged instead.
-- One row per room line and night held. Undo: packages/db/rollback/0125_late_arrival_hold.down.sql.

CREATE TABLE late_arrival_hold (
  tenant_id           uuid NOT NULL,
  id                  uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id         uuid NOT NULL,
  reservation_id      uuid NOT NULL,
  reservation_room_id uuid NOT NULL,
  business_date       date NOT NULL,                                -- the night held and charged
  run_id              uuid NOT NULL,                                -- the audit that held it
  promised_until      timestamptz NOT NULL,                         -- the arrival time the guest gave
  outcome             text NOT NULL DEFAULT 'HELD' CHECK (outcome IN ('HELD','ARRIVED','NO_SHOW','RELEASED')),
  resolved_at         timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, reservation_room_id, business_date),
  CHECK ((outcome = 'HELD') = (resolved_at IS NULL)),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, reservation_id) REFERENCES reservation (tenant_id, id),
  FOREIGN KEY (tenant_id, reservation_room_id) REFERENCES reservation_room (tenant_id, id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES night_audit_run (tenant_id, id)
);
CREATE INDEX late_arrival_hold_open_idx ON late_arrival_hold (tenant_id, property_id, business_date) WHERE outcome = 'HELD';
ALTER TABLE late_arrival_hold ENABLE ROW LEVEL SECURITY;
ALTER TABLE late_arrival_hold FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON late_arrival_hold USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON late_arrival_hold TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON late_arrival_hold TO hos_app;
GRANT DELETE ON late_arrival_hold TO hos_app;                     -- reopening a day removes the holds its audit made, so closing it again decides afresh
