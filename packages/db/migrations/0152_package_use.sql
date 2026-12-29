-- Phase 2, work package D1, slice 3: package consumption (09.13). The kitchen or the desk marks a part of a package as used (a breakfast served, a transfer
-- made), and a report shows what was used and what was not, day by day. Counting is switched off until the owner turns it on in Administration.

-- When a part is used: on the day of the night it belongs to (dinner, a transfer), the next morning (breakfast), or not counted at all (free Wi-Fi).
ALTER TABLE package_part ADD COLUMN used_on text NOT NULL DEFAULT 'SAME_DAY' CHECK (used_on IN ('SAME_DAY','NEXT_DAY','NOT_COUNTED'));
UPDATE package_part SET used_on = 'NOT_COUNTED' WHERE price_minor = 0;

-- A charge for a part of a package added to one booking keeps which part it is ({partId, name, usedOn, count}), so its use can be counted.
ALTER TABLE fixed_charge ADD COLUMN package_part jsonb;

ALTER TABLE property ADD COLUMN count_package_use boolean NOT NULL DEFAULT false;

-- What was used of one thing a room was due on one day. What is due is worked out from the booking each time; only what was used is kept.
CREATE TABLE package_use (
  tenant_id            uuid NOT NULL REFERENCES tenant(id),
  id                   uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id          uuid NOT NULL,
  reservation_room_id  uuid NOT NULL,
  item_key             text NOT NULL CHECK (length(item_key) BETWEEN 3 AND 120),  -- p:<part>:<night>, f:<fixed charge>:<night> or x:<extra>
  service_date         date NOT NULL,
  name                 text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  due                  smallint NOT NULL CHECK (due BETWEEN 1 AND 999),
  used                 smallint NOT NULL CHECK (used BETWEEN 0 AND 999),
  marked_by            uuid NOT NULL,
  marked_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, reservation_room_id, item_key),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, reservation_room_id) REFERENCES reservation_room (tenant_id, id)
);
CREATE INDEX package_use_day ON package_use (tenant_id, property_id, service_date);

ALTER TABLE package_use ENABLE ROW LEVEL SECURITY;
ALTER TABLE package_use FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON package_use USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON package_use TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON package_use TO hos_app;
