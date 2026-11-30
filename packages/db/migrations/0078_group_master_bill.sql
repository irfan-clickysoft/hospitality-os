-- 0078 Group master bill: one bill for the whole group (a MASTER folio), onto which each guest's charges can be moved.
ALTER TABLE folio ADD COLUMN group_id uuid;
ALTER TABLE folio ADD CONSTRAINT folio_group_fk FOREIGN KEY (tenant_id, group_id) REFERENCES reservation_group (tenant_id, id);
CREATE UNIQUE INDEX folio_one_master_per_group ON folio (tenant_id, group_id) WHERE group_id IS NOT NULL AND status <> 'VOID';
ALTER TABLE folio ADD CONSTRAINT folio_group_is_master CHECK (group_id IS NULL OR folio_type = 'MASTER');
-- every move of a guest's bill onto the group bill, so it can be traced and taken back
CREATE TABLE group_transfer (
  tenant_id       uuid NOT NULL REFERENCES tenant(id),
  id              uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id     uuid NOT NULL,
  group_id        uuid NOT NULL,
  reservation_id  uuid NOT NULL,
  from_folio_id   uuid NOT NULL,
  to_folio_id     uuid NOT NULL,
  amount_minor    bigint NOT NULL CHECK (amount_minor > 0),
  from_posting_id uuid NOT NULL,
  to_posting_id   uuid NOT NULL,
  created_by      uuid NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  reversed_at     timestamptz,
  reversed_by     uuid,
  reverse_reason  text,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, group_id) REFERENCES reservation_group (tenant_id, id),
  FOREIGN KEY (tenant_id, from_folio_id) REFERENCES folio (tenant_id, id),
  FOREIGN KEY (tenant_id, to_folio_id) REFERENCES folio (tenant_id, id),
  CHECK ((reversed_at IS NULL) = (reversed_by IS NULL))
);
CREATE INDEX group_transfer_idx ON group_transfer (tenant_id, group_id);
ALTER TABLE group_transfer ENABLE ROW LEVEL SECURITY; ALTER TABLE group_transfer FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON group_transfer USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON group_transfer TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON group_transfer TO hos_app;
