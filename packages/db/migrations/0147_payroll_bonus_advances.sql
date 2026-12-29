-- 0147 Payroll step 3: bonus runs (Eid, or any other bonus) beside the monthly ones, and a register of advances: what each person was given, what the pay
-- runs took back, and what they still owe.
ALTER TABLE payroll_run
  ADD COLUMN kind text NOT NULL DEFAULT 'MONTHLY' CHECK (kind IN ('MONTHLY','EID','BONUS')),
  ADD COLUMN title text CHECK (title IS NULL OR length(btrim(title)) BETWEEN 3 AND 60),
  ADD COLUMN bonus_date date,                                             -- who works here on this day gets it
  ADD COLUMN joined_by date,                                              -- only people who joined on or before this day
  ADD COLUMN bonus_percent integer CHECK (bonus_percent BETWEEN 1 AND 500),   -- of the monthly salary,
  ADD COLUMN bonus_minor bigint CHECK (bonus_minor > 0),                  -- or the same amount for everyone
  ADD CONSTRAINT payroll_run_bonus_check CHECK (CASE WHEN kind = 'MONTHLY' THEN num_nonnulls(title, bonus_date, joined_by, bonus_percent, bonus_minor) = 0
    ELSE title IS NOT NULL AND bonus_date IS NOT NULL AND date_trunc('month', bonus_date)::date = month AND num_nonnulls(bonus_percent, bonus_minor) = 1 END);

ALTER TABLE payroll_line ADD COLUMN kind text NOT NULL DEFAULT 'MONTHLY' CHECK (kind IN ('MONTHLY','EID','BONUS')),
  ADD CONSTRAINT payroll_line_bonus_check CHECK (kind = 'MONTHLY' OR (earned_minor = 0 AND overtime_minor = 0 AND sales_bonus_minor = 0 AND advance_minor = 0 AND unpaid_days = 0));
-- nobody gets the same month's salary, or the same Eid bonus, twice; other bonuses may be given more than once in a month
DROP INDEX payroll_line_once_uq;
CREATE UNIQUE INDEX payroll_line_once_uq ON payroll_line (tenant_id, employee_id, month, kind) WHERE live AND kind <> 'BONUS';
CREATE UNIQUE INDEX payroll_line_run_uq ON payroll_line (tenant_id, run_id, employee_id);
CREATE INDEX payroll_line_advance_idx ON payroll_line (tenant_id, employee_id) WHERE live AND advance_minor > 0;

ALTER TABLE payroll_employee ADD COLUMN advance_monthly_minor bigint CHECK (advance_monthly_minor > 0);   -- taken off each month's pay until nothing is owed; empty: only what is typed

CREATE TABLE payroll_advance (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  seq           integer NOT NULL CHECK (seq > 0),                         -- ADV-0001, across the company
  employee_id   uuid NOT NULL,
  property_id   uuid NOT NULL,                                            -- the person's branch at the time
  kind          text NOT NULL CHECK (kind IN ('GIVEN','OPENING','REPAID')),   -- OPENING: already owed when the register was started, no money moves now
  amount_minor  bigint NOT NULL CHECK (amount_minor > 0),
  currency      char(3) NOT NULL,
  on_date       date NOT NULL,
  book_entry_id uuid,
  note          text CHECK (note IS NULL OR length(note) <= 200),
  created_by    uuid NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  undone_by     uuid,
  undone_at     timestamptz,
  undo_reason   text CHECK (undo_reason IS NULL OR length(undo_reason) <= 300),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, seq),
  UNIQUE (tenant_id, book_entry_id),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES payroll_employee (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, book_entry_id) REFERENCES book_entry (tenant_id, id),
  CHECK ((kind = 'OPENING') = (book_entry_id IS NULL)),
  CHECK ((undone_at IS NULL) = (undone_by IS NULL))
);
CREATE INDEX payroll_advance_employee_idx ON payroll_advance (tenant_id, employee_id);
ALTER TABLE payroll_advance ENABLE ROW LEVEL SECURITY; ALTER TABLE payroll_advance FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON payroll_advance USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON payroll_advance TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON payroll_advance TO hos_app;
