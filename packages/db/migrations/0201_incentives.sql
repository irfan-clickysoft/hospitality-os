-- 0201 Staff targets and incentives (Phase 3 G5, register 31.17). The owner sets rules on what Stay360 already keeps: upsells sold at the desk, rooms
-- cleaned in time, guest scores, the stays of the company accounts a salesperson looks after, and attendance. After a month ends, its statement for a
-- branch holds what each person reached and earned. Someone other than whoever sent it approves it, and the approved amounts go to the sales bonus of a
-- monthly pay run.

-- Most measures are kept against the login that did the work, while payroll pays employees, so an employee can be tied to the login they use.
ALTER TABLE payroll_employee ADD COLUMN user_id uuid;
ALTER TABLE payroll_employee ADD CONSTRAINT payroll_employee_user_fk FOREIGN KEY (tenant_id, user_id) REFERENCES staff_user (tenant_id, id);
CREATE UNIQUE INDEX payroll_employee_user_uq ON payroll_employee (tenant_id, user_id) WHERE user_id IS NOT NULL;

CREATE TABLE incentive_rule (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  name          text NOT NULL CHECK (length(btrim(name)) BETWEEN 3 AND 80),
  measure       text NOT NULL CHECK (measure IN ('UPSELL','CLEANING','GUEST_SCORE','SALES','ATTENDANCE')),
  property_id   uuid,                                                      -- empty: every branch
  job_titles    text[] NOT NULL DEFAULT '{}',                              -- empty: every job
  pays          text NOT NULL CHECK (pays IN ('PERCENT','EACH','FIXED')),  -- a share of the money, an amount for each one, or one amount for reaching the target
  percent_bp    integer CHECK (percent_bp BETWEEN 1 AND 10000),            -- hundredths of a percent
  amount_minor  bigint CHECK (amount_minor > 0),
  target        numeric(16,2) CHECK (target >= 0),                         -- money in minor units, a number of rooms or upsells, a score, or the most days missed
  above_only    boolean NOT NULL DEFAULT false,                            -- only what is above the target pays
  cap_minor     bigint CHECK (cap_minor > 0),                              -- the most one person gets from this rule in a month
  clean_minutes integer CHECK (clean_minutes BETWEEN 1 AND 600),           -- CLEANING: in time means within this many minutes
  clean_types   text[] NOT NULL DEFAULT '{}',
  passed_only   boolean NOT NULL DEFAULT false,                            -- CLEANING: only rooms a supervisor inspected and passed
  score         text CHECK (score IN ('OVERALL','CLEANLINESS','STAFF')),
  min_count     integer CHECK (min_count BETWEEN 1 AND 1000),              -- GUEST_SCORE: at least this many answers
  from_month    date NOT NULL CHECK (extract(day FROM from_month) = 1),
  to_month      date CHECK (extract(day FROM to_month) = 1),
  created_by    uuid NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  ended_by      uuid,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  CHECK (to_month >= from_month - interval '1 month'),                     -- the month before it starts: withdrawn, it never counts
  CHECK ((pays = 'PERCENT') = (percent_bp IS NOT NULL) AND (pays <> 'PERCENT') = (amount_minor IS NOT NULL)),
  CHECK (pays <> 'PERCENT' OR measure IN ('UPSELL','SALES')),
  CHECK (pays <> 'EACH' OR measure IN ('UPSELL','CLEANING')),
  CHECK (pays <> 'FIXED' OR target IS NOT NULL),
  CHECK (NOT above_only OR (pays <> 'FIXED' AND target IS NOT NULL)),
  CHECK ((measure = 'CLEANING') = (clean_minutes IS NOT NULL) AND (measure = 'CLEANING' OR (clean_types = '{}' AND NOT passed_only))),
  CHECK (measure <> 'CLEANING' OR (cardinality(clean_types) > 0 AND clean_types <@ ARRAY['CHECKOUT_CLEAN','STAYOVER','ARRIVAL_PREP','DEEP_CLEAN','ON_DEMAND'])),
  CHECK ((measure = 'GUEST_SCORE') = (score IS NOT NULL) AND (measure = 'GUEST_SCORE') = (min_count IS NOT NULL))
);

-- what a rule says never changes: it is ended, and a new one starts
CREATE FUNCTION incentive_rule_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF to_jsonb(NEW) - 'to_month' - 'ended_by' <> to_jsonb(OLD) - 'to_month' - 'ended_by' THEN RAISE EXCEPTION 'an incentive rule is ended and replaced, not changed'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER incentive_rule_guard BEFORE UPDATE ON incentive_rule FOR EACH ROW EXECUTE FUNCTION incentive_rule_guard();

CREATE TABLE incentive_statement (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id   uuid NOT NULL,
  month         date NOT NULL CHECK (extract(day FROM month) = 1),
  pay_month     date NOT NULL CHECK (extract(day FROM pay_month) = 1),     -- the monthly pay run that pays it
  currency      char(3) NOT NULL,
  status        text NOT NULL DEFAULT 'SUBMITTED' CHECK (status IN ('SUBMITTED','APPROVED','RETURNED','REVERSED')),
  submitted_by  uuid NOT NULL,
  submitted_at  timestamptz NOT NULL DEFAULT now(),
  decided_by    uuid,
  decided_at    timestamptz,
  note          text CHECK (length(note) <= 500),
  reversed_by   uuid,
  reversed_at   timestamptz,
  reverse_reason text CHECK (length(reverse_reason) BETWEEN 3 AND 300),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  CHECK (pay_month >= month),
  CHECK ((status = 'SUBMITTED') = (decided_by IS NULL)),
  CHECK (decided_by IS NULL OR decided_by <> submitted_by),
  CHECK ((status = 'REVERSED') = (reversed_by IS NOT NULL))
);
CREATE UNIQUE INDEX incentive_statement_live_uq ON incentive_statement (tenant_id, property_id, month) WHERE status IN ('SUBMITTED','APPROVED');
CREATE INDEX incentive_statement_pay ON incentive_statement (tenant_id, pay_month) WHERE status = 'APPROVED';

CREATE TABLE incentive_line (
  tenant_id     uuid NOT NULL,
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  statement_id  uuid NOT NULL,
  employee_id   uuid NOT NULL,
  rule_id       uuid NOT NULL,
  month         date NOT NULL,
  live          boolean NOT NULL DEFAULT true,                             -- false once the statement is sent back or reversed
  value         numeric(16,2),                                             -- what was reached, in the rule's measure; empty: it could not be measured
  out_of        integer NOT NULL DEFAULT 0,                                -- how many cleans, upsells, answers, accounts' nights or days it rests on
  reached       boolean NOT NULL,
  reason        text CHECK (reason IN ('NO_LOGIN','PART_MONTH','NOT_MARKED','FEW_ANSWERS')),      -- why nothing could be earned, other than the target
  amount_minor  bigint NOT NULL CHECK (amount_minor >= 0),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, statement_id) REFERENCES incentive_statement (tenant_id, id),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES payroll_employee (tenant_id, id),
  FOREIGN KEY (tenant_id, rule_id) REFERENCES incentive_rule (tenant_id, id),
  CHECK (amount_minor = 0 OR (reached AND value IS NOT NULL))
);
-- nobody earns from the same rule twice for a month, even if they moved to another branch
CREATE UNIQUE INDEX incentive_line_once_uq ON incentive_line (tenant_id, employee_id, rule_id, month) WHERE live;
CREATE INDEX incentive_line_statement ON incentive_line (tenant_id, statement_id);

-- what was sent for approval is what is approved and paid
CREATE FUNCTION incentive_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF to_jsonb(NEW) - 'live' <> to_jsonb(OLD) - 'live' OR (NEW.live AND NOT OLD.live) THEN RAISE EXCEPTION 'an incentive line never changes'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER incentive_line_guard BEFORE UPDATE ON incentive_line FOR EACH ROW EXECUTE FUNCTION incentive_line_guard();

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['incentive_rule','incentive_statement','incentive_line'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON incentive_rule, incentive_statement, incentive_line TO hos_app;
