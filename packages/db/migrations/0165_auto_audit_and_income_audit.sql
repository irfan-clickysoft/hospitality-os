-- 0165 The audit (Phase 2 D4 slice 5: 18.17 automated processing sequences, 18.18 income audit).
-- A branch can let the night audit run by itself at a set time. It starts only when its pre-checks pass: anything that would stop a person (an open
-- cashier session, an overdue departure, counters that disagree…) makes it wait, and the branch can choose to have it wait for the warnings too. It
-- runs in the name of the manager who turned it on, who must still hold the right to run it. Each night's attempt is kept, so the desk sees why it waited.
-- The morning after, the income audit goes through the closed day: the figures, and the lines that deserve a second look (reversals, adjustments,
-- discounts, free nights, rooms in the house with no charge, cash paid out, payments not yet verified, cashier differences, guests who left owing).
-- Each line is marked as checked or as corrected (what was done), and the day is signed off. The sign-off names the close it looked at: a day reopened and
-- closed again needs a new one.

ALTER TABLE property
  ADD COLUMN na_auto_at time CHECK (na_auto_at IS NULL OR na_auto_at >= '20:00' OR na_auto_at < '12:00'),   -- the evening of the day, or the morning after
  ADD COLUMN na_auto_by uuid,
  ADD COLUMN na_auto_wait_warnings boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT property_na_auto_by_fk FOREIGN KEY (tenant_id, na_auto_by) REFERENCES staff_user (tenant_id, id),
  ADD CONSTRAINT property_na_auto_pair CHECK ((na_auto_at IS NULL) = (na_auto_by IS NULL));

-- one row per branch and day: the latest automatic attempt
CREATE TABLE night_audit_auto_try (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  property_id   uuid NOT NULL,
  business_date date NOT NULL,
  outcome       text NOT NULL CHECK (outcome IN ('WAITING','STARTED','NO_RIGHT')),
  reasons       jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(reasons) = 'array'),   -- [{ kind, severity, count, message }]
  tries         integer NOT NULL DEFAULT 1 CHECK (tries >= 1),
  first_at      timestamptz NOT NULL DEFAULT now(),
  last_at       timestamptz NOT NULL DEFAULT now(),
  run_id        uuid,
  PRIMARY KEY (tenant_id, property_id, business_date),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES night_audit_run (tenant_id, id),
  CHECK ((outcome = 'STARTED') = (run_id IS NOT NULL))
);

CREATE TABLE income_audit_mark (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id   uuid NOT NULL,
  business_date date NOT NULL,
  check_kind    text NOT NULL CHECK (check_kind IN ('REVERSALS','ADJUSTMENTS','DISCOUNTS','FREE_NIGHTS','NO_ROOM_CHARGE','PAID_OUTS','PENDING_PAYMENTS','CASHIER_VARIANCE','OPEN_BALANCES')),
  ref           text NOT NULL CHECK (length(ref) BETWEEN 1 AND 120),            -- the line (a posting, payment, session, booking or night), or '*' for the whole check
  outcome       text NOT NULL CHECK (outcome IN ('CHECKED','CORRECTED')),
  note          text CHECK (note IS NULL OR length(note) BETWEEN 3 AND 500),
  marked_by     uuid NOT NULL,
  marked_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, property_id, business_date, check_kind, ref),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, marked_by) REFERENCES staff_user (tenant_id, id),
  CHECK (outcome = 'CHECKED' OR note IS NOT NULL)                              -- a correction says what was done
);

-- kept for good: a sign-off is never changed. A day closed again after it has a new close (run) and needs its own.
CREATE TABLE income_audit_signoff (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id   uuid NOT NULL,
  business_date date NOT NULL,
  run_id        uuid NOT NULL,
  flagged       integer NOT NULL CHECK (flagged >= 0),                          -- lines that needed a look
  corrected     integer NOT NULL CHECK (corrected >= 0),
  note          text CHECK (note IS NULL OR length(note) BETWEEN 3 AND 500),
  signed_by     uuid NOT NULL,
  signed_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, property_id, business_date, run_id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES night_audit_run (tenant_id, id),
  FOREIGN KEY (tenant_id, signed_by) REFERENCES staff_user (tenant_id, id),
  CHECK (corrected <= flagged)
);
CREATE INDEX income_audit_signoff_day ON income_audit_signoff (tenant_id, property_id, business_date DESC);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['night_audit_auto_try','income_audit_mark','income_audit_signoff'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON night_audit_auto_try, income_audit_mark TO hos_app;
GRANT SELECT, INSERT ON income_audit_signoff TO hos_app;

INSERT INTO permission (key, description) VALUES
  ('nightaudit.schedule', 'Let the night audit run by itself at a set time, when its pre-checks pass; it runs in the name of the person who turns it on'),
  ('income_audit.review', 'Go through a closed day the morning after (the income audit): mark the lines that need a look as checked or corrected, and sign the day off')
ON CONFLICT (key) DO NOTHING;
