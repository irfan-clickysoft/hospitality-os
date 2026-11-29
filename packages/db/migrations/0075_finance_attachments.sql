-- 0075 Finance attachments: copies of invoices, receipts and other paper kept with a voucher or an expense request. The files live on the server's disk in the private folder; this table is the index.
CREATE TABLE finance_attachment (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  owner_type    text NOT NULL CHECK (owner_type IN ('VOUCHER','REQUEST')),
  owner_id      uuid NOT NULL,
  file_name     text NOT NULL CHECK (file_name ~ '^[0-9a-f]{32}\.(pdf|jpg|png|webp)$'),
  original_name text NOT NULL CHECK (length(original_name) BETWEEN 1 AND 200),
  content_type  text NOT NULL,
  size_bytes    bigint NOT NULL CHECK (size_bytes > 0),
  uploaded_by   uuid NOT NULL,
  uploaded_at   timestamptz NOT NULL DEFAULT now(),
  removed_at    timestamptz,
  removed_by    uuid,
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX finance_attachment_owner_idx ON finance_attachment (tenant_id, owner_type, owner_id) WHERE removed_at IS NULL;
ALTER TABLE finance_attachment ENABLE ROW LEVEL SECURITY; ALTER TABLE finance_attachment FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON finance_attachment USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON finance_attachment TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON finance_attachment TO hos_app;
