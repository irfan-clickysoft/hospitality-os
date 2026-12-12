-- 0085 One daily email for the owners covering every branch. This row stops it going twice for the same day.
CREATE TABLE owner_digest (
  tenant_id   uuid NOT NULL REFERENCES tenant(id),
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  for_date    date NOT NULL,
  complete    boolean NOT NULL,                 -- true when every branch had closed the day; false when it was sent with branches still open
  sent        integer NOT NULL DEFAULT 0,
  failed      integer NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, for_date)
);
ALTER TABLE owner_digest ENABLE ROW LEVEL SECURITY; ALTER TABLE owner_digest FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON owner_digest USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON owner_digest TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON owner_digest TO hos_app;
ALTER TABLE email_message DROP CONSTRAINT email_message_purpose_check;
ALTER TABLE email_message ADD CONSTRAINT email_message_purpose_check CHECK (purpose IN ('GUEST','COMPANY','QUOTATION','PROPOSAL','REPORT','BRIEF','DIGEST'));
