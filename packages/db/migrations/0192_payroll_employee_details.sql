-- 0192 Payroll: the rest of what a hotel keeps about the people it pays. Who they are (father's name, date of birth, identity card and when it
-- expires), where they live, how they are employed (permanent or on a contract, department, working days a week), who to call in an emergency,
-- and three pictures: the person, and the front and back of the identity card. All of it is optional: a guard can be added with a name and a salary.
ALTER TABLE payroll_employee
  ADD COLUMN father_name      text CHECK (father_name IS NULL OR length(father_name) <= 120),
  ADD COLUMN date_of_birth    date,
  ADD COLUMN gender           text CHECK (gender IN ('MALE','FEMALE','OTHER')),
  ADD COLUMN marital_status   text CHECK (marital_status IN ('SINGLE','MARRIED','WIDOWED','DIVORCED')),
  ADD COLUMN blood_group      text CHECK (blood_group IN ('A+','A-','B+','B-','AB+','AB-','O+','O-')),
  ADD COLUMN cnic_sealed      text,                                            -- the identity card number, encrypted; shown only on the person's own record
  ADD COLUMN cnic_last4       text CHECK (cnic_last4 IS NULL OR length(cnic_last4) = 4),
  ADD COLUMN cnic_expiry      date,
  ADD COLUMN email            text CHECK (email IS NULL OR length(email) <= 160),
  ADD COLUMN address          text CHECK (address IS NULL OR length(address) <= 300),
  ADD COLUMN city             text CHECK (city IS NULL OR length(city) <= 80),
  ADD COLUMN district         text CHECK (district IS NULL OR length(district) <= 80),
  ADD COLUMN village          text CHECK (village IS NULL OR length(village) <= 80),
  ADD COLUMN department       text CHECK (department IS NULL OR length(department) <= 80),
  ADD COLUMN employment_type  text NOT NULL DEFAULT 'PERMANENT' CHECK (employment_type IN ('PERMANENT','CONTRACT','PROBATION','DAILY_WAGE')),
  ADD COLUMN contract_ends_on date,                                            -- when the contract or the probation ends
  ADD COLUMN working_days     smallint CHECK (working_days BETWEEN 1 AND 7),   -- days worked in a week; kept for the record, the pay run does not use it
  ADD CONSTRAINT payroll_employee_cnic_chk CHECK ((cnic_sealed IS NULL) = (cnic_last4 IS NULL));

-- who to call when something happens to the person at work; the first is called first
CREATE TABLE payroll_emergency_contact (
  tenant_id    uuid NOT NULL REFERENCES tenant(id),
  id           bigint GENERATED ALWAYS AS IDENTITY,
  employee_id  uuid NOT NULL,
  position     smallint NOT NULL CHECK (position BETWEEN 1 AND 5),
  name         text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 120),
  relationship text CHECK (relationship IS NULL OR length(relationship) <= 60),
  phone        text NOT NULL CHECK (length(btrim(phone)) BETWEEN 5 AND 30),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, employee_id, position),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES payroll_employee (tenant_id, id)
);

-- the person's picture and the two sides of the identity card. The files live in the private folder on the server's disk; one of each kind at a time.
CREATE TABLE payroll_employee_file (
  tenant_id    uuid NOT NULL REFERENCES tenant(id),
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  employee_id  uuid NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('PHOTO','CNIC_FRONT','CNIC_BACK')),
  file_name    text NOT NULL CHECK (file_name ~ '^[0-9a-f]{32}\.(pdf|jpg|png|webp)$'),
  content_type text NOT NULL,
  size_bytes   bigint NOT NULL CHECK (size_bytes > 0),
  uploaded_by  uuid NOT NULL,
  uploaded_at  timestamptz NOT NULL DEFAULT now(),
  removed_at   timestamptz,
  removed_by   uuid,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES payroll_employee (tenant_id, id)
);
CREATE UNIQUE INDEX payroll_employee_file_one_idx ON payroll_employee_file (tenant_id, employee_id, kind) WHERE removed_at IS NULL;

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['payroll_emergency_contact','payroll_employee_file'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, DELETE ON payroll_emergency_contact TO hos_app;
GRANT SELECT, INSERT, UPDATE ON payroll_employee_file TO hos_app;
