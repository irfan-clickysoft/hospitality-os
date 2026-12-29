-- 0165 The income audit (Phase 2 D4 slice 5: 18.18). The night audit running by itself (18.17) is main's automatic night run (0149).
-- The morning after, the income audit goes through the closed day: the figures, and the lines that deserve a second look (reversals, adjustments,
-- discounts, free nights, rooms in the house with no charge, cash paid out, payments not yet verified, cashier differences, guests who left owing).
-- Each line is marked as checked or as corrected (what was done), and the day is signed off. The sign-off names the close it looked at: a day reopened and
-- closed again needs a new one.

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
  FOREACH t IN ARRAY ARRAY['income_audit_mark','income_audit_signoff'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON income_audit_mark TO hos_app;
GRANT SELECT, INSERT ON income_audit_signoff TO hos_app;

INSERT INTO permission (key, description) VALUES
  ('income_audit.review', 'Go through a closed day the morning after (the income audit): mark the lines that need a look as checked or corrected, and sign the day off')
ON CONFLICT (key) DO NOTHING;
