-- 0161 Phase 2 D10 slice 1: sales (docs/opera-gap-analysis/03-phase-2-plan.md#d10). One sales team for the business, like the company accounts it sells to.
--   sales_lead         someone who may buy: where they came from and which salesperson has them (20.01); qualified, it becomes an opportunity
--   sales_opportunity  business being worked: its stage on the pipeline, what it is worth to the branch and when it is expected to close (20.02, 20.09)
--   sales_activity     a call, visit, e-mail or meeting, logged against an account, a lead or an opportunity (20.04); one planned for a day is a
--                      follow-up the salesperson is reminded of (20.05)

CREATE TABLE sales_lead (
  tenant_id       uuid NOT NULL REFERENCES tenant(id),
  id              uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id     uuid,                                                                 -- the branch it is for; none: any branch
  name            text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 160),          -- the business or the person
  contact_name    text CHECK (contact_name IS NULL OR length(btrim(contact_name)) BETWEEN 2 AND 120),
  phone           text CHECK (phone IS NULL OR length(phone) <= 40),
  email           text CHECK (email IS NULL OR length(email) <= 254),
  source          text NOT NULL CHECK (source IN ('PHONE','EMAIL','WEBSITE','WALK_IN','REFERRAL','EVENT','SOCIAL','OTHER')),
  company_id      uuid,                                                                 -- the account it is, once there is one
  owner_id        uuid NOT NULL,                                                        -- the salesperson who has it
  status          text NOT NULL DEFAULT 'NEW' CHECK (status IN ('NEW','WORKING','QUALIFIED','DISQUALIFIED')),
  note            text CHECK (note IS NULL OR length(note) <= 2000),
  closed_reason   text CHECK (closed_reason IS NULL OR length(btrim(closed_reason)) BETWEEN 3 AND 300),
  closed_at       timestamptz,
  opportunity_id  uuid,                                                                 -- what it became when qualified
  created_by      uuid NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  version         integer NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES company (tenant_id, id),
  FOREIGN KEY (tenant_id, owner_id) REFERENCES staff_user (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES staff_user (tenant_id, id),
  CONSTRAINT sales_lead_disqualified CHECK ((status = 'DISQUALIFIED') = (closed_reason IS NOT NULL)),
  CONSTRAINT sales_lead_qualified CHECK ((status = 'QUALIFIED') = (opportunity_id IS NOT NULL)),
  CONSTRAINT sales_lead_closed CHECK ((status IN ('QUALIFIED','DISQUALIFIED')) = (closed_at IS NOT NULL))
);
CREATE INDEX sales_lead_owner ON sales_lead (tenant_id, owner_id, status);

CREATE TABLE sales_opportunity (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id   uuid NOT NULL,                                                          -- the branch the business is for; its value is in the branch's currency
  name          text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 160),
  company_id    uuid,
  lead_id       uuid,                                                                   -- the lead it came from
  owner_id      uuid NOT NULL,
  stage         text NOT NULL DEFAULT 'PROSPECT' CHECK (stage IN ('PROSPECT','PROPOSAL','NEGOTIATION','WON','LOST')),
  value_minor   bigint NOT NULL CHECK (value_minor >= 0),                                -- what it is expected to bring the branch
  currency      text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  expected_on   date NOT NULL,                                                          -- when it is expected to be won or lost
  room_nights   integer CHECK (room_nights IS NULL OR room_nights BETWEEN 1 AND 100000),
  note          text CHECK (note IS NULL OR length(note) <= 2000),
  lost_reason   text CHECK (lost_reason IS NULL OR length(btrim(lost_reason)) BETWEEN 3 AND 300),
  closed_at     timestamptz,                                                            -- won or lost
  created_by    uuid NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  version       integer NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES company (tenant_id, id),
  FOREIGN KEY (tenant_id, lead_id) REFERENCES sales_lead (tenant_id, id),
  FOREIGN KEY (tenant_id, owner_id) REFERENCES staff_user (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES staff_user (tenant_id, id),
  CONSTRAINT sales_opportunity_lost CHECK ((stage = 'LOST') = (lost_reason IS NOT NULL)),
  CONSTRAINT sales_opportunity_closed CHECK ((stage IN ('WON','LOST')) = (closed_at IS NOT NULL))
);
CREATE UNIQUE INDEX sales_opportunity_lead_uq ON sales_opportunity (tenant_id, lead_id) WHERE lead_id IS NOT NULL;   -- a lead becomes one opportunity
CREATE INDEX sales_opportunity_stage ON sales_opportunity (tenant_id, stage, expected_on);
CREATE INDEX sales_opportunity_company ON sales_opportunity (tenant_id, company_id) WHERE company_id IS NOT NULL;
ALTER TABLE sales_lead ADD FOREIGN KEY (tenant_id, opportunity_id) REFERENCES sales_opportunity (tenant_id, id);

CREATE TABLE sales_activity (
  tenant_id       uuid NOT NULL REFERENCES tenant(id),
  id              uuid NOT NULL DEFAULT gen_random_uuid(),
  kind            text NOT NULL CHECK (kind IN ('CALL','VISIT','EMAIL','MEETING')),
  subject         text NOT NULL CHECK (length(btrim(subject)) BETWEEN 2 AND 160),
  note            text CHECK (note IS NULL OR length(note) <= 2000),
  company_id      uuid,                                                                 -- the account it was with
  lead_id         uuid,
  opportunity_id  uuid,
  owner_id        uuid NOT NULL,                                                        -- who does it, or did it
  status          text NOT NULL CHECK (status IN ('PLANNED','DONE','CANCELLED')),
  due_on          date,                                                                 -- planned: the day it is due, and the salesperson is reminded
  done_at         timestamptz,
  outcome         text CHECK (outcome IS NULL OR length(outcome) <= 1000),
  cancelled_reason text CHECK (cancelled_reason IS NULL OR length(btrim(cancelled_reason)) BETWEEN 3 AND 300),
  created_by      uuid NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  version         integer NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES company (tenant_id, id),
  FOREIGN KEY (tenant_id, lead_id) REFERENCES sales_lead (tenant_id, id),
  FOREIGN KEY (tenant_id, opportunity_id) REFERENCES sales_opportunity (tenant_id, id),
  FOREIGN KEY (tenant_id, owner_id) REFERENCES staff_user (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES staff_user (tenant_id, id),
  CONSTRAINT sales_activity_about CHECK (company_id IS NOT NULL OR lead_id IS NOT NULL OR opportunity_id IS NOT NULL),
  CONSTRAINT sales_activity_planned CHECK (status <> 'PLANNED' OR (due_on IS NOT NULL AND done_at IS NULL)),
  CONSTRAINT sales_activity_done CHECK (status <> 'DONE' OR done_at IS NOT NULL),
  CONSTRAINT sales_activity_cancelled CHECK ((status = 'CANCELLED') = (cancelled_reason IS NOT NULL))
);
CREATE INDEX sales_activity_due ON sales_activity (tenant_id, owner_id, due_on) WHERE status = 'PLANNED';
CREATE INDEX sales_activity_company ON sales_activity (tenant_id, company_id) WHERE company_id IS NOT NULL;
CREATE INDEX sales_activity_lead ON sales_activity (tenant_id, lead_id) WHERE lead_id IS NOT NULL;
CREATE INDEX sales_activity_opportunity ON sales_activity (tenant_id, opportunity_id) WHERE opportunity_id IS NOT NULL;

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['sales_lead','sales_opportunity','sales_activity'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON sales_lead, sales_opportunity, sales_activity TO hos_app;   -- worked on, never removed

INSERT INTO permission (key, description) VALUES
  ('sales.view', 'See the sales pipeline: leads, opportunities and the calls, visits and e-mails logged with accounts'),
  ('sales.manage', 'Work the sales pipeline: add and qualify leads, move opportunities between stages, log and plan sales activities')
ON CONFLICT (key) DO NOTHING;
