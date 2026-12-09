-- 0082 Daily owners' summary: one email per property per closed business day, sent to the owners when the day closes. This row stops it going twice for the same day.
CREATE TABLE daily_brief (
  tenant_id   uuid NOT NULL REFERENCES tenant(id),
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL,
  for_date    date NOT NULL,
  sent        integer NOT NULL DEFAULT 0,
  failed      integer NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, property_id, for_date),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id)
);
ALTER TABLE daily_brief ENABLE ROW LEVEL SECURITY; ALTER TABLE daily_brief FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON daily_brief USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON daily_brief TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON daily_brief TO hos_app;
ALTER TABLE email_message DROP CONSTRAINT email_message_purpose_check;
ALTER TABLE email_message ADD CONSTRAINT email_message_purpose_check CHECK (purpose IN ('GUEST','COMPANY','QUOTATION','PROPOSAL','REPORT','BRIEF'));
