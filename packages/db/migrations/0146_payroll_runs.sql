-- 0146 Payroll step 2: the monthly pay run. It is prepared from the employees and their salaries, approved by someone else (which puts the cost in the
-- ledger and what is owed to staff in Salaries Payable), and then paid from a bank account or a branch's cash, which is entered in that book.
CREATE TABLE payroll_run (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  seq           integer NOT NULL CHECK (seq > 0),                        -- PR-0001, across the company
  month         date NOT NULL CHECK (month = date_trunc('month', month)::date),
  property_id   uuid,                                                    -- one branch's staff; empty: every branch
  status        text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','SUBMITTED','APPROVED','CANCELLED','REVERSED')),
  currency      char(3) NOT NULL,
  created_by    uuid NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  submitted_by  uuid,
  submitted_at  timestamptz,
  decided_by    uuid,                                                    -- who approved it, or sent it back
  decided_at    timestamptz,
  decision_note text CHECK (decision_note IS NULL OR length(decision_note) <= 500),
  cost_date     date,                                                    -- the day the cost counts from, set on approval
  voucher_id    uuid,                                                    -- the voucher approval posted; none while ledger posting is off
  closed_by     uuid,                                                    -- who cancelled or reversed it
  closed_at     timestamptz,
  close_reason  text CHECK (close_reason IS NULL OR length(close_reason) <= 300),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, seq),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, voucher_id) REFERENCES voucher (tenant_id, id),
  CHECK (status NOT IN ('SUBMITTED','APPROVED','REVERSED') OR submitted_by IS NOT NULL),
  CHECK (status NOT IN ('APPROVED','REVERSED') OR (decided_by IS NOT NULL AND decided_by <> created_by AND decided_by <> submitted_by AND cost_date IS NOT NULL))
);

-- money paid to staff: one entry in the Bank Book or a branch's Cash Book, for one branch
CREATE TABLE payroll_payment (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  run_id        uuid NOT NULL,
  property_id   uuid NOT NULL,
  book_entry_id uuid NOT NULL,
  created_by    uuid NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  undone_by     uuid,
  undone_at     timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, book_entry_id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES payroll_run (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, book_entry_id) REFERENCES book_entry (tenant_id, id)
);
CREATE INDEX payroll_payment_run_idx ON payroll_payment (tenant_id, run_id);

CREATE TABLE payroll_line (
  tenant_id         uuid NOT NULL REFERENCES tenant(id),
  id                uuid NOT NULL DEFAULT gen_random_uuid(),
  run_id            uuid NOT NULL,
  employee_id       uuid NOT NULL,
  month             date NOT NULL,
  live              boolean NOT NULL DEFAULT true,                       -- false once the run is cancelled or reversed
  property_id       uuid NOT NULL,                                       -- the person's branch when it was prepared
  salary_minor      bigint NOT NULL CHECK (salary_minor > 0),            -- the full monthly salary
  outside_days      integer NOT NULL DEFAULT 0 CHECK (outside_days BETWEEN 0 AND 30),   -- before joining or after leaving; a month counts as 30 days
  unpaid_days       numeric(3,1) NOT NULL DEFAULT 0 CHECK (unpaid_days >= 0 AND unpaid_days * 2 = trunc(unpaid_days * 2)),
  earned_minor      bigint NOT NULL CHECK (earned_minor >= 0),           -- the salary for the days that count
  overtime_minor    bigint NOT NULL DEFAULT 0 CHECK (overtime_minor >= 0),
  bonus_minor       bigint NOT NULL DEFAULT 0 CHECK (bonus_minor >= 0),
  sales_bonus_minor bigint NOT NULL DEFAULT 0 CHECK (sales_bonus_minor >= 0),
  advance_minor     bigint NOT NULL DEFAULT 0 CHECK (advance_minor >= 0),
  tax_minor         bigint NOT NULL DEFAULT 0 CHECK (tax_minor >= 0),
  net_minor         bigint NOT NULL CHECK (net_minor >= 0),
  note              text CHECK (note IS NULL OR length(note) <= 200),
  updated_by        uuid,                                                -- who last changed it by hand; they cannot approve the run
  payment_id        uuid,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES payroll_run (tenant_id, id),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES payroll_employee (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, payment_id) REFERENCES payroll_payment (tenant_id, id),
  CHECK (outside_days + unpaid_days <= 30),
  CHECK (net_minor = earned_minor + overtime_minor + bonus_minor + sales_bonus_minor - advance_minor - tax_minor)
);
-- nobody is in two live pay runs for the same month
CREATE UNIQUE INDEX payroll_line_once_uq ON payroll_line (tenant_id, employee_id, month) WHERE live;
CREATE INDEX payroll_line_run_idx ON payroll_line (tenant_id, run_id);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['payroll_run','payroll_payment','payroll_line'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO hos_app', t);
  END LOOP;
END $$;
GRANT DELETE ON payroll_line TO hos_app;   -- someone who left is taken out of a draft
