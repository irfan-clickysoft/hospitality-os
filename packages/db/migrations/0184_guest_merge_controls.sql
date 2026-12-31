-- 0184 Guest merges: a permission of its own to approve one, and a status for a request its asker withdrew.
--   guest.merge  approve merging two guest profiles. A merge moves bookings, bills and records at every branch and cannot be undone, so, like every
--                other two-person check, approving it is a right of its own and not part of looking after profiles (guest.manage). The role sync
--                gives it to the managers' roles.
--   WITHDRAWN    the person who asked took the request back. It has a decision time and no decider: the decider of a merge is never its asker,
--                and a withdrawal was refused as a REJECTED row without one.
INSERT INTO permission (key, description) VALUES
  ('guest.merge', 'Approve merging two guest profiles into one')
ON CONFLICT (key) DO NOTHING;

DO $$ DECLARE c record; BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'guest_merge'::regclass AND contype = 'c'
    AND (pg_get_constraintdef(oid) LIKE '%''REJECTED''%' OR pg_get_constraintdef(oid) LIKE '%decided_by IS NULL%') LOOP
    EXECUTE format('ALTER TABLE guest_merge DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;
ALTER TABLE guest_merge ADD CONSTRAINT guest_merge_status_check CHECK (status IN ('PENDING','DONE','REJECTED','WITHDRAWN'));
ALTER TABLE guest_merge ADD CONSTRAINT guest_merge_decided_check
  CHECK ((status = 'PENDING') = (decided_at IS NULL) AND (decided_by IS NULL) = (status IN ('PENDING','WITHDRAWN')));
