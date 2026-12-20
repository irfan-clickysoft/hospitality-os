-- 0097 A repair job raised from a complaint. The work order remembers the case it came from, so the case shows how the repair is going and
-- the job shows whose complaint it answers. A case has at most one job under way at a time; once that one is done, cancelled or rejected,
-- another can be raised (the guest may say it is still not right).
ALTER TABLE work_order
  ADD COLUMN case_id uuid,
  ADD CONSTRAINT work_order_case_fk FOREIGN KEY (tenant_id, case_id) REFERENCES case_record (tenant_id, id);
CREATE UNIQUE INDEX work_order_one_live_per_case ON work_order (tenant_id, case_id)
  WHERE case_id IS NOT NULL AND status IN ('REQUESTED','OPEN','ASSIGNED','IN_PROGRESS','WAITING');
CREATE INDEX work_order_case_idx ON work_order (tenant_id, case_id) WHERE case_id IS NOT NULL;
