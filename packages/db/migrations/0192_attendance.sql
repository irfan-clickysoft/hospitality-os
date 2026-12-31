-- 0192 Staff attendance (Phase 3 G1 slice 1): each employee's day at their branch, marked by a supervisor, clocked on the screen or read from an attendance
-- machine's file; and the owner's payroll settings that turn it into the pay run's unpaid days and overtime. An employee is not a login, so attendance is
-- kept for employees (payroll_employee), not for staff users. Those who mark attendance see names and job titles, never pay.
INSERT INTO permission (key, description) VALUES
 ('attendance.view', 'See the attendance sheet of a branch'),
 ('attendance.mark', 'Mark attendance at a branch, clock staff in and out, and load the attendance machine''s file')
ON CONFLICT (key) DO NOTHING;

-- the person's number on the branch's attendance machine
ALTER TABLE payroll_employee ADD COLUMN device_code text CHECK (device_code IS NULL OR device_code ~ '^[A-Za-z0-9-]{1,20}$');
CREATE UNIQUE INDEX payroll_employee_device_uq ON payroll_employee (tenant_id, property_id, device_code) WHERE device_code IS NOT NULL;

-- the owner's rules for turning attendance into pay; empty until the owner sets them, and then overtime is counted but not paid
CREATE TABLE payroll_setting (
  tenant_id         uuid PRIMARY KEY REFERENCES tenant(id),
  work_day_minutes  integer CHECK (work_day_minutes BETWEEN 60 AND 960),     -- a normal working day; time worked beyond it is overtime
  overtime_percent  integer CHECK (overtime_percent BETWEEN 50 AND 400),     -- overtime is paid at this share of the hourly rate (salary / 30 / the working day)
  updated_by        uuid NOT NULL,
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE attendance_day (
  tenant_id         uuid NOT NULL REFERENCES tenant(id),
  employee_id       uuid NOT NULL,
  work_date         date NOT NULL,                                           -- a night shift counts on the day it started
  property_id       uuid NOT NULL,                                           -- the branch that kept it: the person's branch on that day
  status            text NOT NULL CHECK (status IN ('PRESENT','HALF_DAY','ABSENT','OFF','HOLIDAY','PAID_LEAVE','UNPAID_LEAVE')),
  time_in           time,
  time_out          time,                                                    -- earlier than time_in: the shift ended after midnight
  overtime_minutes  integer NOT NULL DEFAULT 0 CHECK (overtime_minutes BETWEEN 0 AND 960),
  overtime_set      boolean NOT NULL DEFAULT false,                          -- typed by hand; otherwise worked out from the times and the owner's working day
  source            text NOT NULL CHECK (source IN ('DESK','CLOCK','DEVICE')),   -- marked by hand, clocked on the screen, or read from the machine's file
  note              text CHECK (note IS NULL OR length(note) <= 200),
  marked_by         uuid NOT NULL,
  marked_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, employee_id, work_date),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES payroll_employee (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  CHECK (time_out IS NULL OR time_in IS NOT NULL),
  CHECK (time_out IS NULL OR time_out <> time_in),
  CHECK (status IN ('PRESENT','HALF_DAY') OR (time_in IS NULL AND overtime_minutes = 0 AND NOT overtime_set))
);
CREATE INDEX attendance_day_branch_idx ON attendance_day (tenant_id, property_id, work_date);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['payroll_setting','attendance_day'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON payroll_setting TO hos_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON attendance_day TO hos_app;   -- a day marked by mistake can be cleared; every change is in the audit log
