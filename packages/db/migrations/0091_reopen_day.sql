-- 0091 Reopening the last closed day: the owner or a General Manager can undo the most recent night audit while nothing has been recorded on the next day.
-- The run stays on record as REOPENED (with who, when and why); the business date goes back; that day's snapshot is removed so closing again rebuilds it.

INSERT INTO permission (key, description) VALUES
 ('nightaudit.reopen', 'Reopen the last closed business day (undo the most recent night audit), with a reason, before anything is recorded on the next day')
ON CONFLICT (key) DO NOTHING;

ALTER TABLE night_audit_run DROP CONSTRAINT IF EXISTS night_audit_run_status_check;
ALTER TABLE night_audit_run ADD CONSTRAINT night_audit_run_status_check CHECK (status IN ('RUNNING','FAILED','COMPLETED','REOPENED'));
ALTER TABLE night_audit_run
  ADD COLUMN reopened_at   timestamptz,
  ADD COLUMN reopened_by   uuid,
  ADD COLUMN reopen_reason text CHECK (reopen_reason IS NULL OR length(reopen_reason) <= 500),
  ADD COLUMN reopen_result jsonb,
  ADD CONSTRAINT night_audit_run_reopened_by_fk FOREIGN KEY (tenant_id, reopened_by) REFERENCES staff_user (tenant_id, id),
  ADD CONSTRAINT night_audit_run_reopen_complete CHECK (status <> 'REOPENED' OR (reopened_at IS NOT NULL AND reopened_by IS NOT NULL AND reopen_reason IS NOT NULL));

-- Only a completed run can be reopened, and a reopened run stays reopened (the day is closed again by a new run).
CREATE FUNCTION night_audit_run_status_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'REOPENED' AND NEW.status <> 'REOPENED' THEN
    RAISE EXCEPTION 'a reopened night audit cannot change again' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.status = 'REOPENED' AND OLD.status NOT IN ('COMPLETED','REOPENED') THEN
    RAISE EXCEPTION 'only a completed night audit can be reopened' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.status = 'COMPLETED' AND NEW.status NOT IN ('COMPLETED','REOPENED') THEN
    RAISE EXCEPTION 'a completed night audit can only be reopened' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER night_audit_run_status BEFORE UPDATE OF status ON night_audit_run FOR EACH ROW EXECUTE FUNCTION night_audit_run_status_guard();

-- The day's snapshot stays append-only, except that the rows written by a run that has since been reopened may be removed (closing the day again writes new ones).
CREATE FUNCTION day_snapshot_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND EXISTS (SELECT 1 FROM night_audit_run r WHERE r.tenant_id = OLD.tenant_id AND r.id = OLD.run_id AND r.status = 'REOPENED') THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION '% on % is not allowed (append-only table)', TG_OP, TG_TABLE_NAME USING ERRCODE = 'integrity_constraint_violation';
END $$;
DROP TRIGGER daily_stats_append_only ON daily_property_stats;
CREATE TRIGGER daily_stats_append_only BEFORE UPDATE OR DELETE ON daily_property_stats FOR EACH ROW EXECUTE FUNCTION day_snapshot_guard();
DROP TRIGGER daily_revenue_append_only ON daily_revenue_line;
CREATE TRIGGER daily_revenue_append_only BEFORE UPDATE OR DELETE ON daily_revenue_line FOR EACH ROW EXECUTE FUNCTION day_snapshot_guard();
GRANT DELETE ON daily_property_stats, daily_revenue_line TO hos_app;
