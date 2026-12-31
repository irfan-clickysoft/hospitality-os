-- 0190 Cash kept with a person. A branch far from head office does not send its cash there: it hands it to somebody nearby, who keeps it and
-- makes payments from it. Until now every handover counted as head office's cash, so head office's Cash Book held money it never had.
--   cash_account         such a place: its name, who keeps the cash, and a Cash Book and (once ledger posting is on) a ledger account of its own.
--   cash_account_branch  the branches that hand their cash over there, each from a date. A branch with no row hands its cash to head office, as before.
--   cash_handover        cash_account_id: where the cash went (NULL: head office); place_chosen: whether whoever recorded it had the choice.
--                        A handover is never edited, so one recorded before its branch had a cash account stays as it was, and
--   cash_handover_move   says where that cash really went (the last row counts), when a branch's date reaches back over it.
CREATE TABLE cash_account (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  name          text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 80),
  keeper_name   text NOT NULL CHECK (length(btrim(keeper_name)) BETWEEN 2 AND 120),
  keeper_title  text CHECK (keeper_title IS NULL OR length(keeper_title) <= 80),
  currency      char(3) NOT NULL,
  gl_account_id uuid,
  status        text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','CLOSED')),
  version       integer NOT NULL DEFAULT 1,
  created_by    uuid NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, gl_account_id) REFERENCES gl_account (tenant_id, id)
);
CREATE UNIQUE INDEX cash_account_name_uq ON cash_account (tenant_id, lower(btrim(name))) WHERE status = 'ACTIVE';
CREATE UNIQUE INDEX cash_account_gl_uq ON cash_account (tenant_id, gl_account_id) WHERE gl_account_id IS NOT NULL;

CREATE TABLE cash_account_branch (
  tenant_id       uuid NOT NULL REFERENCES tenant(id),
  property_id     uuid NOT NULL,
  cash_account_id uuid NOT NULL,
  since           date NOT NULL,
  set_by          uuid NOT NULL,
  set_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, property_id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, cash_account_id) REFERENCES cash_account (tenant_id, id)
);
CREATE INDEX cash_account_branch_idx ON cash_account_branch (tenant_id, cash_account_id);

ALTER TABLE cash_handover ADD COLUMN cash_account_id uuid, ADD COLUMN place_chosen boolean NOT NULL DEFAULT false;
ALTER TABLE cash_handover ADD FOREIGN KEY (tenant_id, cash_account_id) REFERENCES cash_account (tenant_id, id);

CREATE TABLE cash_handover_move (
  tenant_id       uuid NOT NULL,
  handover_id     uuid NOT NULL,
  n               integer NOT NULL CHECK (n > 0),
  cash_account_id uuid,                                    -- NULL: back to head office
  moved_by        uuid NOT NULL,
  moved_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, handover_id, n),
  FOREIGN KEY (tenant_id, handover_id) REFERENCES cash_handover (tenant_id, id),
  FOREIGN KEY (tenant_id, cash_account_id) REFERENCES cash_account (tenant_id, id)
);
CREATE TRIGGER cash_handover_move_append_only BEFORE UPDATE OR DELETE ON cash_handover_move FOR EACH ROW EXECUTE FUNCTION prevent_mutation();
CREATE TRIGGER cash_handover_move_no_truncate BEFORE TRUNCATE ON cash_handover_move FOR EACH STATEMENT EXECUTE FUNCTION prevent_mutation();

-- its Cash Book: entries may say which branch they were for, and belong to this book, not to that branch's own cash
ALTER TABLE book_entry ADD COLUMN cash_account_id uuid;
ALTER TABLE book_entry ADD FOREIGN KEY (tenant_id, cash_account_id) REFERENCES cash_account (tenant_id, id);
ALTER TABLE book_entry ADD CONSTRAINT book_entry_cash_account CHECK (cash_account_id IS NULL OR book = 'CASH');
CREATE INDEX book_entry_cash_account_idx ON book_entry (tenant_id, cash_account_id, entry_date) WHERE cash_account_id IS NOT NULL;

ALTER TABLE book_opening ADD COLUMN cash_account_id uuid;
ALTER TABLE book_opening ADD FOREIGN KEY (tenant_id, cash_account_id) REFERENCES cash_account (tenant_id, id);
ALTER TABLE book_opening ADD CONSTRAINT book_opening_cash_account CHECK (cash_account_id IS NULL OR (book = 'CASH' AND property_id IS NULL));
DROP INDEX book_opening_head_office_uq;
CREATE UNIQUE INDEX book_opening_head_office_uq ON book_opening (tenant_id) WHERE book = 'CASH' AND property_id IS NULL AND cash_account_id IS NULL;
CREATE UNIQUE INDEX book_opening_cash_account_uq ON book_opening (tenant_id, cash_account_id) WHERE cash_account_id IS NOT NULL;

-- petty cash can be issued from it
ALTER TABLE petty_issue DROP CONSTRAINT petty_issue_source_check;
ALTER TABLE petty_issue ADD CONSTRAINT petty_issue_source_check CHECK (source IN ('BANK','BRANCH_CASH','HEAD_OFFICE_CASH','CASH_ACCOUNT'));
ALTER TABLE petty_issue ADD COLUMN cash_account_id uuid;
ALTER TABLE petty_issue ADD FOREIGN KEY (tenant_id, cash_account_id) REFERENCES cash_account (tenant_id, id);
ALTER TABLE petty_issue ADD CONSTRAINT petty_issue_cash_account CHECK ((coalesce(source, '') = 'CASH_ACCOUNT') = (cash_account_id IS NOT NULL));

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['cash_account','cash_account_branch','cash_handover_move'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON cash_account TO hos_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON cash_account_branch TO hos_app;
GRANT SELECT, INSERT ON cash_handover_move TO hos_app;
