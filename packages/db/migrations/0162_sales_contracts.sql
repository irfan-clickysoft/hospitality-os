-- 0162 Phase 2, work package D10 slice 2 (docs/opera-gap-analysis/03-phase-2-plan.md#d10): contracts with companies and the account's salesperson.
--   company.sales_owner_id   the salesperson who looks after the account: their production is the stays booked for the accounts they look after (20.11)
--   sales_contract           an agreement with a company: valid between two dates, for one branch or every branch, with the nights it commits to,
--                            sent, then signed with a copy of the signed paper kept; due for renewal a set number of days before it ends (20.08).
--                            A renewal is a new contract that starts the day after; ended early (or let lapse) it says why. Nothing is removed.

ALTER TABLE company ADD COLUMN sales_owner_id uuid;
ALTER TABLE company ADD CONSTRAINT company_sales_owner_fk FOREIGN KEY (tenant_id, sales_owner_id) REFERENCES staff_user (tenant_id, id);
CREATE INDEX company_sales_owner ON company (tenant_id, sales_owner_id) WHERE sales_owner_id IS NOT NULL;

CREATE TABLE sales_contract (
  tenant_id        uuid NOT NULL REFERENCES tenant(id),
  id               uuid NOT NULL DEFAULT gen_random_uuid(),
  seq              integer NOT NULL CHECK (seq > 0),
  company_id       uuid NOT NULL,
  property_id      uuid,                                 -- one branch; every branch when empty
  owner_id         uuid NOT NULL,                        -- the salesperson who looks after it
  title            text NOT NULL CHECK (length(btrim(title)) BETWEEN 2 AND 160),
  valid_from       date NOT NULL,
  valid_to         date NOT NULL,
  notice_days      integer NOT NULL DEFAULT 60 CHECK (notice_days BETWEEN 0 AND 365),
  room_nights      integer CHECK (room_nights IS NULL OR room_nights BETWEEN 1 AND 100000),
  terms            text CHECK (terms IS NULL OR length(terms) <= 4000),
  rate_proposal_id uuid,
  opportunity_id   uuid,
  renewed_from_id  uuid,
  status           text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','SENT','SIGNED','ENDED')),
  sent_at          timestamptz,
  signed_on        date,
  signed_by_name   text CHECK (signed_by_name IS NULL OR length(btrim(signed_by_name)) BETWEEN 2 AND 160),
  signed_file      text CHECK (signed_file IS NULL OR signed_file ~ '^[0-9a-f]{32}\.(pdf|jpg|png|webp)$'),
  signed_file_name text CHECK (signed_file_name IS NULL OR length(signed_file_name) BETWEEN 1 AND 200),
  signed_file_type text,
  signed_file_size bigint CHECK (signed_file_size IS NULL OR signed_file_size > 0),
  signed_recorded_by uuid,
  signed_recorded_at timestamptz,
  ended_reason     text CHECK (ended_reason IS NULL OR length(btrim(ended_reason)) BETWEEN 3 AND 300),
  ended_at         timestamptz,
  created_by       uuid NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  version          integer NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, seq),
  FOREIGN KEY (tenant_id, company_id) REFERENCES company (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, owner_id) REFERENCES staff_user (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES staff_user (tenant_id, id),
  FOREIGN KEY (tenant_id, signed_recorded_by) REFERENCES staff_user (tenant_id, id),
  FOREIGN KEY (tenant_id, rate_proposal_id) REFERENCES rate_proposal (tenant_id, id),
  FOREIGN KEY (tenant_id, opportunity_id) REFERENCES sales_opportunity (tenant_id, id),
  FOREIGN KEY (tenant_id, renewed_from_id) REFERENCES sales_contract (tenant_id, id),
  CONSTRAINT sales_contract_dates CHECK (valid_to >= valid_from),
  CONSTRAINT sales_contract_sent CHECK (status = 'DRAFT' OR status = 'ENDED' OR sent_at IS NOT NULL OR signed_on IS NOT NULL),
  -- signed means all of it: the day, who signed for the company, and the copy of the signed paper
  CONSTRAINT sales_contract_signed CHECK ((signed_on IS NULL) = (signed_file IS NULL) AND (signed_on IS NULL) = (signed_by_name IS NULL) AND (signed_on IS NULL) = (signed_recorded_at IS NULL)
    AND (signed_file IS NULL) = (signed_file_name IS NULL) AND (signed_file IS NULL) = (signed_file_type IS NULL) AND (signed_file IS NULL) = (signed_file_size IS NULL)),
  CONSTRAINT sales_contract_signed_status CHECK (status <> 'SIGNED' OR signed_on IS NOT NULL),
  CONSTRAINT sales_contract_ended CHECK ((status = 'ENDED') = (ended_reason IS NOT NULL) AND (ended_reason IS NULL) = (ended_at IS NULL))
);
-- a contract is renewed once: a renewal that is still alive (not ended) blocks another
CREATE UNIQUE INDEX sales_contract_one_renewal ON sales_contract (tenant_id, renewed_from_id) WHERE renewed_from_id IS NOT NULL AND status <> 'ENDED';
CREATE INDEX sales_contract_company ON sales_contract (tenant_id, company_id);
CREATE INDEX sales_contract_owner ON sales_contract (tenant_id, owner_id, valid_to) WHERE status = 'SIGNED';

ALTER TABLE sales_contract ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_contract FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sales_contract USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON sales_contract TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON sales_contract TO hos_app;   -- kept, never removed
