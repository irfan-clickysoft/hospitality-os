-- 0079 Line-level moves onto the group bill: which charges (with their tax and discounts) a move took, so one tax invoice can itemise exactly what the group is paying for.
CREATE TABLE group_transfer_line (
  tenant_id    uuid NOT NULL REFERENCES tenant(id),
  transfer_id  uuid NOT NULL,
  posting_id   uuid NOT NULL,
  root_id      uuid NOT NULL,                   -- the charge the guest picked; its tax and discounts ride along with it
  PRIMARY KEY (tenant_id, transfer_id, posting_id),
  FOREIGN KEY (tenant_id, transfer_id) REFERENCES group_transfer (tenant_id, id)
);
CREATE INDEX group_transfer_line_posting_idx ON group_transfer_line (tenant_id, posting_id);
ALTER TABLE group_transfer_line ENABLE ROW LEVEL SECURITY; ALTER TABLE group_transfer_line FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON group_transfer_line USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON group_transfer_line TO hos_admin;
GRANT SELECT, INSERT ON group_transfer_line TO hos_app;
