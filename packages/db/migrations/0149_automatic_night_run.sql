-- 0149 The night audit can run by itself: per branch, at an hour of the morning (05:00 unless changed), when nothing is in its way. If something is, the people who
-- may run it are told by email, and it tries again every few minutes for three hours (apps/api/src/night-audit/automatic.ts). Off until a manager switches it on.
-- night_audit_run.mode has had AUTO since 0011; it is used from now on.

CREATE TABLE night_run_schedule (
  tenant_id      uuid NOT NULL,
  property_id    uuid NOT NULL,
  active         boolean NOT NULL DEFAULT false,
  run_hour       smallint NOT NULL DEFAULT 5 CHECK (run_hour BETWEEN 0 AND 8),     -- on the branch's clock, on the day after the business day it closes
  -- guests who were due and have not come: marked as no-shows, as the night audit always does, or left for a person to look at first
  missing_guests text NOT NULL DEFAULT 'NO_SHOW' CHECK (missing_guests IN ('NO_SHOW','WAIT')),
  set_by         uuid NOT NULL,                                                    -- who switched it on or changed it last: the runs are recorded under their name, marked AUTO
  set_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, property_id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, set_by) REFERENCES staff_user (tenant_id, id)
);

-- One row per branch and business day it tried to close by itself: how it went, and when people were told (at most one email a night).
CREATE TABLE night_run_attempt (
  tenant_id     uuid NOT NULL,
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id   uuid NOT NULL,
  business_date date NOT NULL,                                                     -- the day to be closed
  status        text NOT NULL CHECK (status IN ('WAITING','FAILED','DONE')),
  reasons       jsonb NOT NULL DEFAULT '[]'::jsonb,                                -- what is in the way: [{kind, count}], no guest details
  error         text,
  failures      integer NOT NULL DEFAULT 0,                                        -- runs that stopped at a step; after three it is left to a person
  run_id        uuid,
  first_at      timestamptz NOT NULL,
  last_at       timestamptz NOT NULL,
  told_on       date,                                                              -- the calendar day people were last emailed about it
  told          integer NOT NULL DEFAULT 0,                                        -- how many people that email reached
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, property_id, business_date),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES night_audit_run (tenant_id, id)
);

ALTER TABLE night_run_schedule ENABLE ROW LEVEL SECURITY; ALTER TABLE night_run_schedule FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON night_run_schedule USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
ALTER TABLE night_run_attempt ENABLE ROW LEVEL SECURITY; ALTER TABLE night_run_attempt FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON night_run_attempt USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON night_run_schedule, night_run_attempt TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON night_run_schedule, night_run_attempt TO hos_app;

ALTER TABLE email_message DROP CONSTRAINT email_message_purpose_check;
ALTER TABLE email_message ADD CONSTRAINT email_message_purpose_check CHECK (purpose IN ('GUEST','COMPANY','QUOTATION','PROPOSAL','REPORT','BRIEF','DIGEST','SIGN_IN','NIGHT_RUN'));
