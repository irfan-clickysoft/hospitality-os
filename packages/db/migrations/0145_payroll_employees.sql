-- 0145 Payroll step 1: the people the hotels pay, and what each is paid. An employee is not a login: guards and cleaners are paid too. The monthly pay run comes next.
INSERT INTO permission (key, description) VALUES
 ('payroll.view',    'See employees and what they are paid'),
 ('payroll.prepare', 'Add and change employees and their salaries, and prepare payroll'),
 ('payroll.approve', 'Approve payroll prepared by someone else')
ON CONFLICT (key) DO NOTHING;

CREATE TABLE payroll_employee (
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  seq            integer NOT NULL CHECK (seq > 0),                       -- EMP-0001, across the company
  full_name      text NOT NULL CHECK (length(btrim(full_name)) BETWEEN 2 AND 120),
  job_title      text NOT NULL CHECK (length(btrim(job_title)) BETWEEN 2 AND 80),
  property_id    uuid NOT NULL,                                          -- the branch that bears the cost
  joined_on      date NOT NULL,
  left_on        date,                                                   -- the last working day; empty while they work here
  phone          text CHECK (phone IS NULL OR length(phone) <= 30),
  pay_method     text NOT NULL CHECK (pay_method IN ('CASH','BANK')),
  bank_name      text CHECK (bank_name IS NULL OR length(bank_name) <= 80),
  account_title  text CHECK (account_title IS NULL OR length(account_title) <= 120),
  account_sealed text,                                                   -- account number or IBAN, encrypted; only the last four digits are readable
  account_last4  text CHECK (account_last4 IS NULL OR length(account_last4) = 4),
  note           text CHECK (note IS NULL OR length(note) <= 300),
  created_by     uuid NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_by     uuid,
  updated_at     timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, seq),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  CHECK (left_on IS NULL OR left_on >= joined_on),
  CHECK ((account_sealed IS NULL) = (account_last4 IS NULL)),
  CHECK (pay_method = 'CASH' OR (bank_name IS NOT NULL AND account_sealed IS NOT NULL))
);
CREATE INDEX payroll_employee_branch_idx ON payroll_employee (tenant_id, property_id);

-- what each is paid a month, from which month. Never edited: a later line for the same month corrects the earlier one, and both stay.
CREATE TABLE payroll_salary (
  tenant_id    uuid NOT NULL REFERENCES tenant(id),
  id           bigint GENERATED ALWAYS AS IDENTITY,
  employee_id  uuid NOT NULL,
  from_month   date NOT NULL CHECK (from_month = date_trunc('month', from_month)::date),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency     char(3) NOT NULL,
  reason       text NOT NULL CHECK (length(btrim(reason)) BETWEEN 3 AND 200),
  created_by   uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES payroll_employee (tenant_id, id)
);
CREATE INDEX payroll_salary_employee_idx ON payroll_salary (tenant_id, employee_id, from_month DESC, id DESC);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['payroll_employee','payroll_salary'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON payroll_employee TO hos_app;
GRANT SELECT, INSERT ON payroll_salary TO hos_app;
