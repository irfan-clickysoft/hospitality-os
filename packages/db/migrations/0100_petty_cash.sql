-- 0100 Petty cash. Each branch is issued a fixed sum (PKR 100,000 at Sunset) and keeps its expenses, with their bills, in the petty
-- cash book (book_entry, book PETTY). When 80% of it is spent the branch sends a summary of those expenses for approval; once the
-- CEO approves it online the branch applies for the next issue, and finance records that issue, paid from a bank account or in cash.
-- The next issue is added to what is left, not used to top the fund back up.
INSERT INTO permission (key, description) VALUES
 ('pettycash.keep',    'Keep a branch''s petty cash: record expenses with their bills, send the summary for approval and apply for the next issue'),
 ('pettycash.approve', 'Review petty cash summaries and their bills, and approve them or send them back')
ON CONFLICT (key) DO NOTHING;

CREATE TABLE petty_fund (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id   uuid NOT NULL,
  issue_minor   bigint NOT NULL CHECK (issue_minor > 0),                 -- what is issued each time: 100,000
  refill_pct    integer NOT NULL DEFAULT 80 CHECK (refill_pct BETWEEN 10 AND 100),   -- the summary can be sent once this share of an issue is spent
  currency      char(3) NOT NULL,
  keeper        text CHECK (keeper IS NULL OR length(btrim(keeper)) BETWEEN 2 AND 80),  -- who holds the cash at the branch
  opening_minor bigint NOT NULL DEFAULT 0 CHECK (opening_minor >= 0),    -- petty cash already in hand when the fund was set up here
  opening_date  date NOT NULL,                                           -- the petty cash book starts on this day
  created_by    uuid NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_by    uuid,
  updated_at    timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, property_id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id)
);

-- the summary of a branch's petty expenses, sent for approval
CREATE TABLE petty_claim (
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  seq            integer NOT NULL CHECK (seq > 0),                       -- PCS-0001, across the company
  fund_id        uuid NOT NULL,
  property_id    uuid NOT NULL,
  status         text NOT NULL DEFAULT 'SUBMITTED' CHECK (status IN ('SUBMITTED','RETURNED','APPROVED')),
  spent_minor    bigint NOT NULL,                                        -- the expenses in it, less any money returned into petty cash
  entry_count    integer NOT NULL,
  first_date     date NOT NULL,
  last_date      date NOT NULL,
  balance_minor  bigint NOT NULL,                                        -- petty cash in hand when it was sent
  note           text CHECK (note IS NULL OR length(note) <= 500),
  submitted_by   uuid NOT NULL,
  submitted_at   timestamptz NOT NULL DEFAULT now(),
  decided_by     uuid,
  decided_at     timestamptz,
  decision_note  text CHECK (decision_note IS NULL OR length(decision_note) <= 500),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, seq),
  FOREIGN KEY (tenant_id, fund_id) REFERENCES petty_fund (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  CHECK ((status = 'SUBMITTED') = (decided_at IS NULL)),
  CHECK (status <> 'RETURNED' OR length(btrim(coalesce(decision_note, ''))) >= 3)
);
CREATE INDEX petty_claim_fund_idx ON petty_claim (tenant_id, fund_id, seq);

-- each issue of petty cash: the first one, or the next one applied for after a summary is approved
CREATE TABLE petty_issue (
  tenant_id          uuid NOT NULL REFERENCES tenant(id),
  id                 uuid NOT NULL DEFAULT gen_random_uuid(),
  fund_id            uuid NOT NULL,
  property_id        uuid NOT NULL,
  claim_id           uuid,                                               -- the approved summary it follows; none for the first issue
  status             text NOT NULL CHECK (status IN ('REQUESTED','ISSUED')),
  amount_minor       bigint NOT NULL CHECK (amount_minor > 0),
  requested_by       uuid,
  requested_at       timestamptz,
  source             text CHECK (source IN ('BANK','BRANCH_CASH','HEAD_OFFICE_CASH')),
  payment_account_id uuid,
  entry_id           uuid,                                               -- the receipt in the petty cash book
  issued_by          uuid,
  issued_at          timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, claim_id),
  FOREIGN KEY (tenant_id, fund_id) REFERENCES petty_fund (tenant_id, id),
  FOREIGN KEY (tenant_id, claim_id) REFERENCES petty_claim (tenant_id, id),
  FOREIGN KEY (tenant_id, payment_account_id) REFERENCES payment_account (tenant_id, id),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES book_entry (tenant_id, id),
  CHECK ((status = 'ISSUED') = (entry_id IS NOT NULL AND issued_at IS NOT NULL AND source IS NOT NULL)),
  CHECK ((source = 'BANK') = (payment_account_id IS NOT NULL) OR source IS NULL)
);
CREATE INDEX petty_issue_fund_idx ON petty_issue (tenant_id, fund_id);

-- a petty cash entry belongs to the summary it was sent in (none while it is still open); an expense without a bill says why
ALTER TABLE book_entry ADD COLUMN petty_claim_id uuid;
ALTER TABLE book_entry ADD FOREIGN KEY (tenant_id, petty_claim_id) REFERENCES petty_claim (tenant_id, id);
ALTER TABLE book_entry ADD COLUMN no_bill_reason text CHECK (no_bill_reason IS NULL OR length(btrim(no_bill_reason)) BETWEEN 3 AND 200);
ALTER TABLE book_entry ADD CONSTRAINT book_entry_claim_petty CHECK (petty_claim_id IS NULL OR book = 'PETTY');
CREATE INDEX book_entry_claim_idx ON book_entry (tenant_id, petty_claim_id) WHERE petty_claim_id IS NOT NULL;

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['petty_fund','petty_claim','petty_issue'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO hos_app', t);
  END LOOP;
END $$;
