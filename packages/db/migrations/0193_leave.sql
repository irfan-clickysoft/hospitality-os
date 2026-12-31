-- 0193 Staff leave (Phase 3 G1 slice 2): the owner's kinds of leave with their days a year, and requests for leave that someone other than the person
-- who entered them approves. An approved request writes its days on the attendance sheet (0192): paid while the person's balance for the year lasts,
-- unpaid beyond it. A balance is never stored: it is the year's days less the paid leave days on the sheet.
INSERT INTO permission (key, description) VALUES
 ('leave.request', 'Ask for leave for a person at a branch, and withdraw a request not yet decided'),
 ('leave.approve', 'Approve or refuse leave at a branch that someone else asked for, and cancel or end approved leave')
ON CONFLICT (key) DO NOTHING;

CREATE TABLE leave_type (
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  name           text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 40),
  paid           boolean NOT NULL,
  days_per_year  integer CHECK (days_per_year BETWEEN 1 AND 365),            -- a paid kind's days in a calendar year; an unpaid kind has none
  active         boolean NOT NULL DEFAULT true,                             -- a kind no longer offered stays on the requests that used it
  created_by     uuid NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_by     uuid,
  updated_at     timestamptz,
  PRIMARY KEY (tenant_id, id),
  CHECK (paid = (days_per_year IS NOT NULL))
);
CREATE UNIQUE INDEX leave_type_name_uq ON leave_type (tenant_id, lower(btrim(name)));

CREATE TABLE leave_request (
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  seq            integer NOT NULL,                                          -- L-0001 in the business
  employee_id    uuid NOT NULL,
  property_id    uuid NOT NULL,                                             -- the person's branch when it was asked
  leave_type_id  uuid NOT NULL,
  from_date      date NOT NULL,
  to_date        date NOT NULL,                                             -- shortened when approved leave is ended early
  reason         text CHECK (reason IS NULL OR length(reason) <= 200),
  status         text NOT NULL DEFAULT 'REQUESTED' CHECK (status IN ('REQUESTED','APPROVED','REFUSED','CANCELLED')),
  paid_days      integer NOT NULL DEFAULT 0 CHECK (paid_days >= 0),         -- what the approval wrote on the sheet
  unpaid_days    integer NOT NULL DEFAULT 0 CHECK (unpaid_days >= 0),
  requested_by   uuid NOT NULL,
  requested_at   timestamptz NOT NULL DEFAULT now(),
  decided_by     uuid,
  decided_at     timestamptz,
  decision_note  text CHECK (decision_note IS NULL OR length(decision_note) <= 200),
  closed_by      uuid,                                                      -- who withdrew, cancelled or ended it early
  closed_at      timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, seq),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES payroll_employee (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, leave_type_id) REFERENCES leave_type (tenant_id, id),
  CHECK (to_date >= from_date AND to_date - from_date < 92),
  CHECK (decided_by IS NULL OR decided_by <> requested_by),                 -- never decided by the person who entered it
  CHECK (status NOT IN ('APPROVED','REFUSED') OR decided_by IS NOT NULL),
  -- one person is not asked for, or on, leave twice for the same day
  EXCLUDE USING gist (tenant_id WITH =, employee_id WITH =, daterange(from_date, to_date, '[]') WITH &&) WHERE (status IN ('REQUESTED','APPROVED'))
);
CREATE INDEX leave_request_branch_idx ON leave_request (tenant_id, property_id, from_date);
CREATE INDEX leave_request_waiting_idx ON leave_request (tenant_id, property_id) WHERE status = 'REQUESTED';

-- a day on the sheet that an approved request wrote: it is changed by cancelling or ending the leave, not by hand
ALTER TABLE attendance_day ADD COLUMN leave_request_id uuid;
ALTER TABLE attendance_day ADD CONSTRAINT attendance_day_leave_fkey FOREIGN KEY (tenant_id, leave_request_id) REFERENCES leave_request (tenant_id, id);
ALTER TABLE attendance_day DROP CONSTRAINT attendance_day_source_check;
ALTER TABLE attendance_day ADD CONSTRAINT attendance_day_source_check CHECK (source IN ('DESK','CLOCK','DEVICE','LEAVE'));
ALTER TABLE attendance_day ADD CONSTRAINT attendance_day_leave_check CHECK ((source = 'LEAVE') = (leave_request_id IS NOT NULL) AND (leave_request_id IS NULL OR status IN ('PAID_LEAVE','UNPAID_LEAVE')));
CREATE INDEX attendance_day_leave_idx ON attendance_day (tenant_id, leave_request_id) WHERE leave_request_id IS NOT NULL;

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['leave_type','leave_request'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO hos_app', t);     -- nothing is deleted: a request is withdrawn, refused or cancelled
  END LOOP;
END $$;
