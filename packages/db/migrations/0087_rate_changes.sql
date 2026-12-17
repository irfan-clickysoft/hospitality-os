-- 0087 Seasons, single-date prices and restrictions are proposed by one manager and go live only when a different manager approves them.
INSERT INTO permission (key, description) VALUES ('rate.approve', 'Approve or reject a proposed season, date price or restriction so it goes live (never your own proposal)') ON CONFLICT (key) DO NOTHING;
CREATE TABLE rate_change (
  tenant_id    uuid NOT NULL REFERENCES tenant(id),
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id  uuid NOT NULL,
  rate_plan_id uuid NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('SEASON_ADD','SEASON_DELETE','OVERRIDE','RESTRICTION_ADD','RESTRICTION_DELETE')),
  payload      jsonb NOT NULL,
  summary      text NOT NULL CHECK (length(summary) <= 400),
  detail       jsonb NOT NULL DEFAULT '[]',
  status       text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED','CANCELLED','FAILED')),
  created_by   uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  decided_by   uuid,
  decided_at   timestamptz,
  decision_note text CHECK (decision_note IS NULL OR length(decision_note) <= 500),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, rate_plan_id) REFERENCES rate_plan (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES staff_user (tenant_id, id),
  FOREIGN KEY (tenant_id, decided_by) REFERENCES staff_user (tenant_id, id)
);
CREATE INDEX rate_change_open ON rate_change (tenant_id, property_id, status, created_at DESC);
ALTER TABLE rate_change ENABLE ROW LEVEL SECURITY; ALTER TABLE rate_change FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rate_change USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON rate_change TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON rate_change TO hos_app;
