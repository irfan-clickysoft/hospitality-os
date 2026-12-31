-- 0127 Maker–checker for payment policies: nobody publishes a policy they drafted, and nobody publishes one they changed.
-- A draft can be edited by any manager; whoever edits it becomes one of its makers, so a second manager cannot rewrite a colleague's draft and put it in force alone.
ALTER TABLE payment_policy ADD COLUMN edited_by uuid[] NOT NULL DEFAULT '{}';
ALTER TABLE payment_policy ADD CONSTRAINT payment_policy_checker_not_editor CHECK (published_by IS NULL OR NOT (published_by = ANY (edited_by)));

-- Once published, who changed the draft is fixed too.
CREATE OR REPLACE FUNCTION payment_policy_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'DRAFT' THEN RAISE EXCEPTION 'A published payment policy is kept: retire it instead'; END IF;
    RETURN OLD;
  END IF;
  IF OLD.status <> 'DRAFT' AND (NEW.policy_key, NEW.version, NEW.property_id, NEW.name, NEW.priority, NEW.conditions, NEW.requirement, NEW.created_by, NEW.created_at, NEW.published_by, NEW.published_at, NEW.edited_by)
     IS DISTINCT FROM (OLD.policy_key, OLD.version, OLD.property_id, OLD.name, OLD.priority, OLD.conditions, OLD.requirement, OLD.created_by, OLD.created_at, OLD.published_by, OLD.published_at, OLD.edited_by) THEN
    RAISE EXCEPTION 'A published payment policy cannot be changed: draft a new version';
  END IF;
  IF OLD.status = 'RETIRED' AND NEW.status <> 'RETIRED' THEN RAISE EXCEPTION 'A retired payment policy stays retired'; END IF;
  RETURN NEW;
END $$;
