-- 0124 Revenue Protect: payment policies, each booking's payment terms, follow-up, calls, exceptions and staff-assisted OTA cases.
-- Nothing here changes a booking that already exists: bookings made before this have no terms row and keep working exactly as before.
-- No card data of any kind is stored: no card number, expiry, security code or authentication value has a column here (docs/revenue-protect/09-security-and-pci.md).
-- Undo: packages/db/rollback/0124_revenue_protect.down.sql (drops what this adds, and its data).

-- ───────────── what a business's plan includes ─────────────
-- Set by Stay360, never by the business itself (hos_app may only read it). No row: every Revenue Protect feature, as for businesses that started before plans existed.
-- Prices live in the subscription system, not here.
CREATE TABLE revenue_protect_plan (
  tenant_id    uuid PRIMARY KEY REFERENCES tenant(id),
  tier         text CHECK (tier IN ('BASIC','PROFESSIONAL','ENTERPRISE')),
  features_on  text[] NOT NULL DEFAULT '{}',                                         -- on top of the tier
  features_off text[] NOT NULL DEFAULT '{}',                                         -- taken out of the tier
  note         text,
  set_by       text NOT NULL,                                                        -- the Stay360 person who set it
  updated_at   timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE revenue_protect_plan ENABLE ROW LEVEL SECURITY; ALTER TABLE revenue_protect_plan FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON revenue_protect_plan USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON revenue_protect_plan TO hos_admin;
GRANT SELECT ON revenue_protect_plan TO hos_app;

-- ───────────── payment policies ─────────────
-- Versioned: a published policy is never edited. A change is a new version (same policy_key), drafted, then published by somebody else, which retires the one before.
CREATE TABLE payment_policy (
  tenant_id    uuid NOT NULL REFERENCES tenant(id),
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  policy_key   text NOT NULL CHECK (policy_key ~ '^[a-z0-9-]{2,40}$'),
  version      integer NOT NULL CHECK (version >= 1),
  property_id  uuid,                                                                  -- empty: every branch of the business
  name         text NOT NULL CHECK (length(name) BETWEEN 2 AND 80),
  priority     integer NOT NULL DEFAULT 0 CHECK (priority BETWEEN -100 AND 100),
  conditions   jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(conditions) = 'object'),
  requirement  jsonb NOT NULL CHECK (jsonb_typeof(requirement) = 'object' AND requirement ? 'method' AND requirement ? 'due'),
  status       text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','PUBLISHED','RETIRED')),
  note         text,
  created_by   uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  published_by uuid,
  published_at timestamptz,
  retired_by   uuid,
  retired_at   timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, policy_key, version),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  CHECK ((published_at IS NULL) = (published_by IS NULL) AND (status = 'DRAFT') = (published_at IS NULL)),
  CHECK ((status = 'RETIRED') = (retired_at IS NOT NULL)),
  CHECK (published_by IS NULL OR published_by <> created_by)                          -- maker–checker: nobody publishes their own policy
);
CREATE UNIQUE INDEX payment_policy_one_published ON payment_policy (tenant_id, policy_key) WHERE status = 'PUBLISHED';
CREATE INDEX payment_policy_live_idx ON payment_policy (tenant_id, property_id) WHERE status = 'PUBLISHED';
ALTER TABLE payment_policy ENABLE ROW LEVEL SECURITY; ALTER TABLE payment_policy FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON payment_policy USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON payment_policy TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON payment_policy TO hos_app;
-- Once published, what a policy says is fixed: retiring it is the only change. A draft can be edited, or deleted.
CREATE FUNCTION payment_policy_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'DRAFT' THEN RAISE EXCEPTION 'A published payment policy is kept: retire it instead'; END IF;
    RETURN OLD;
  END IF;
  IF OLD.status <> 'DRAFT' AND (NEW.policy_key, NEW.version, NEW.property_id, NEW.name, NEW.priority, NEW.conditions, NEW.requirement, NEW.created_by, NEW.created_at, NEW.published_by, NEW.published_at)
     IS DISTINCT FROM (OLD.policy_key, OLD.version, OLD.property_id, OLD.name, OLD.priority, OLD.conditions, OLD.requirement, OLD.created_by, OLD.created_at, OLD.published_by, OLD.published_at) THEN
    RAISE EXCEPTION 'A published payment policy cannot be changed: draft a new version';
  END IF;
  IF OLD.status = 'RETIRED' AND NEW.status <> 'RETIRED' THEN RAISE EXCEPTION 'A retired payment policy stays retired'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payment_policy_frozen BEFORE UPDATE OR DELETE ON payment_policy FOR EACH ROW EXECUTE FUNCTION payment_policy_frozen();
GRANT DELETE ON payment_policy TO hos_app;

-- ───────────── each booking's payment terms ─────────────
-- What the booking was made under: written when it is booked, and again (a new version) when a change to the booking re-applies the same terms. Never rewritten.
CREATE TABLE reservation_payment_terms (
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  reservation_id uuid NOT NULL,
  version        integer NOT NULL CHECK (version >= 1),
  property_id    uuid NOT NULL,
  reason         text NOT NULL CHECK (reason IN ('BOOKED','MODIFIED')),
  basis          text NOT NULL CHECK (basis IN ('RATE_PLAN','POLICY')),
  policy_id      uuid,
  responsibility text NOT NULL CHECK (responsibility IN ('GUEST_PAYS_PROPERTY','PAY_AT_PROPERTY','OTA_COLLECTED','COMPANY_BILLED','PAY_AT_CHECK_IN')),
  required_minor bigint NOT NULL CHECK (required_minor >= 0),
  due_at         timestamptz,
  request_from   timestamptz,
  terms          jsonb NOT NULL CHECK (jsonb_typeof(terms) = 'object'),
  requirement    jsonb,                                                               -- the policy's requirement, re-applied when the booking changes
  created_by     uuid,                                                                -- empty: the server (a booking made online)
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, reservation_id, version),
  FOREIGN KEY (tenant_id, reservation_id) REFERENCES reservation (tenant_id, id),
  FOREIGN KEY (tenant_id, policy_id) REFERENCES payment_policy (tenant_id, id),
  CHECK ((basis = 'POLICY') = (policy_id IS NOT NULL))
);
CREATE INDEX reservation_payment_terms_policy_idx ON reservation_payment_terms (tenant_id, policy_id) WHERE policy_id IS NOT NULL;
ALTER TABLE reservation_payment_terms ENABLE ROW LEVEL SECURITY; ALTER TABLE reservation_payment_terms FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON reservation_payment_terms USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON reservation_payment_terms TO hos_admin;
GRANT SELECT, INSERT ON reservation_payment_terms TO hos_app;
CREATE TRIGGER reservation_payment_terms_append_only BEFORE UPDATE OR DELETE ON reservation_payment_terms FOR EACH ROW EXECUTE FUNCTION prevent_mutation();
CREATE TRIGGER reservation_payment_terms_no_truncate BEFORE TRUNCATE ON reservation_payment_terms FOR EACH STATEMENT EXECUTE FUNCTION prevent_mutation();

-- A hold made for a guest who pays online: it becomes a confirmed booking by itself once the advance is in, and lapses like any hold if it is not.
ALTER TABLE reservation ADD COLUMN confirm_on_payment boolean NOT NULL DEFAULT false;

-- ───────────── how each OTA's guests pay, per branch ─────────────
-- Read from the branch's contract with the OTA by a person, who answers for it. Until somebody has, the OTA's guests are never sent a payment request.
CREATE TABLE channel_payment_profile (
  tenant_id              uuid NOT NULL REFERENCES tenant(id),
  property_id            uuid NOT NULL,
  source                 text NOT NULL CHECK (source IN ('OTA_BOOKING_COM','OTA_AIRBNB','OTA_AGODA','OTA_OTHER')),
  collection             text NOT NULL CHECK (collection IN ('OTA_COLLECTS','PROPERTY_COLLECTS','VIRTUAL_CARD')),
  off_platform_requests  text NOT NULL DEFAULT 'UNCONFIRMED' CHECK (off_platform_requests IN ('ALLOWED','NOT_ALLOWED','UNCONFIRMED')),
  card_replacement_hours smallint NOT NULL DEFAULT 24 CHECK (card_replacement_hours BETWEEN 1 AND 168),   -- how long the OTA gives a guest to update an invalid card
  no_show_report_hours   smallint NOT NULL DEFAULT 48 CHECK (no_show_report_hours BETWEEN 1 AND 720),     -- by when a no-show must be reported, from the check-in time
  terms_note             text CHECK (length(terms_note) <= 1000),                                      -- where in the contract this was read
  terms_checked_by       uuid,
  terms_checked_at       timestamptz,
  updated_by             uuid NOT NULL,
  updated_at             timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, property_id, source),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  CHECK ((terms_checked_by IS NULL) = (terms_checked_at IS NULL)),
  CHECK (off_platform_requests <> 'ALLOWED' OR (terms_checked_by IS NOT NULL AND coalesce(length(btrim(terms_note)), 0) >= 3))
);
ALTER TABLE channel_payment_profile ENABLE ROW LEVEL SECURITY; ALTER TABLE channel_payment_profile FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON channel_payment_profile USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON channel_payment_profile TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON channel_payment_profile TO hos_app;

-- ───────────── a branch's Revenue Protect settings ─────────────
CREATE TABLE rp_settings (
  tenant_id   uuid NOT NULL REFERENCES tenant(id),
  property_id uuid NOT NULL,
  follow_up   jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(follow_up) = 'object'),   -- off until switched on
  risk        jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(risk) = 'object'),        -- changes to the default weights
  no_show     jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(no_show) = 'object'),     -- the arrivals cut-off and grace
  updated_by  uuid NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, property_id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id)
);
ALTER TABLE rp_settings ENABLE ROW LEVEL SECURITY; ALTER TABLE rp_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rp_settings USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON rp_settings TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON rp_settings TO hos_app;

-- ───────────── follow-up ─────────────
-- One row per step per booking (the unique key is what stops a guest being reminded twice). The deadline step is a review by a person: nothing is cancelled by a step.
CREATE TABLE rp_task (
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id    uuid NOT NULL,
  reservation_id uuid NOT NULL,
  step_key       text NOT NULL CHECK (step_key ~ '^[a-z0-9-]{1,40}$'),
  action         text NOT NULL CHECK (action IN ('REMIND','CALL','ESCALATE','FINAL_REMINDER','DEADLINE_REVIEW','PROMISE_DUE','LATE_ARRIVAL_DUE')),
  segment        text,
  due_at         timestamptz NOT NULL,
  for_manager    boolean NOT NULL DEFAULT false,
  status         text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','DONE','SKIPPED')),
  email_tried_at timestamptz,                                                         -- the server tried to write to the guest itself, once
  done_how       text CHECK (done_how IN ('EMAIL','WHATSAPP','PHONE','SMS','IN_PERSON','NOT_NEEDED')),
  done_by        uuid,                                                                -- empty, when done: the server (an email) or the money arrived
  done_at        timestamptz,
  skip_reason    text CHECK (skip_reason IN ('PAID','BOOKING_CLOSED','EXCEPTION','ARRIVED','NO_LONGER_DUE','TERMS_CHANGED')),
  note           text CHECK (length(note) <= 1000),
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, reservation_id, step_key),
  FOREIGN KEY (tenant_id, reservation_id) REFERENCES reservation (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  CHECK ((status = 'OPEN') = (done_at IS NULL)),
  CHECK ((status = 'SKIPPED') = (skip_reason IS NOT NULL))
);
CREATE INDEX rp_task_open_idx ON rp_task (tenant_id, property_id, due_at) WHERE status = 'OPEN';
ALTER TABLE rp_task ENABLE ROW LEVEL SECURITY; ALTER TABLE rp_task FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rp_task USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON rp_task TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON rp_task TO hos_app;

-- Every call or message to the guest about the money and how it went. Kept as it was said.
CREATE TABLE rp_contact_log (
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id    uuid NOT NULL,
  reservation_id uuid NOT NULL,
  task_id        uuid,
  contact_how    text NOT NULL CHECK (contact_how IN ('PHONE','WHATSAPP','EMAIL','SMS','IN_PERSON')),
  outcome        text NOT NULL CHECK (outcome IN ('ARRIVAL_CONFIRMED','PAYMENT_PROMISED','PAYMENT_HELP','NO_ANSWER','WRONG_CONTACT','CANCELLATION_REQUESTED','LATE_ARRIVAL','MANAGER_FOLLOW_UP')),
  promised_at    timestamptz,                                                          -- when the guest said they would pay
  arrival_at     timestamptz,                                                          -- when the guest said they would arrive
  note           text CHECK (length(note) <= 1000),
  created_by     uuid NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, reservation_id) REFERENCES reservation (tenant_id, id),
  FOREIGN KEY (tenant_id, task_id) REFERENCES rp_task (tenant_id, id),
  CHECK (outcome <> 'PAYMENT_PROMISED' OR promised_at IS NOT NULL),
  CHECK (outcome <> 'LATE_ARRIVAL' OR arrival_at IS NOT NULL)
);
CREATE INDEX rp_contact_log_booking_idx ON rp_contact_log (tenant_id, reservation_id, created_at);
ALTER TABLE rp_contact_log ENABLE ROW LEVEL SECURITY; ALTER TABLE rp_contact_log FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rp_contact_log USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON rp_contact_log TO hos_admin;
GRANT SELECT, INSERT ON rp_contact_log TO hos_app;
CREATE TRIGGER rp_contact_log_append_only BEFORE UPDATE OR DELETE ON rp_contact_log FOR EACH ROW EXECUTE FUNCTION prevent_mutation();
CREATE TRIGGER rp_contact_log_no_truncate BEFORE TRUNCATE ON rp_contact_log FOR EACH STATEMENT EXECUTE FUNCTION prevent_mutation();

-- A manager's decision that a booking's advance is not needed (WAIVE), may come later (EXTEND), or that the last such decision no longer stands (REVOKE). The latest row counts.
CREATE TABLE rp_exception (
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id    uuid NOT NULL,
  reservation_id uuid NOT NULL,
  kind           text NOT NULL CHECK (kind IN ('WAIVE','EXTEND','REVOKE')),
  until_at       timestamptz,
  reason_code    text NOT NULL CHECK (reason_code IN ('RETURNING_GUEST','CORPORATE_ARRANGEMENT','PAYMENT_PROBLEM','GUEST_IN_CONTACT','MANAGER_DISCRETION','OTHER')),
  note           text NOT NULL CHECK (length(note) BETWEEN 3 AND 1000),
  created_by     uuid NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, reservation_id) REFERENCES reservation (tenant_id, id),
  CHECK ((kind = 'EXTEND') = (until_at IS NOT NULL))
);
CREATE INDEX rp_exception_booking_idx ON rp_exception (tenant_id, reservation_id, created_at);
ALTER TABLE rp_exception ENABLE ROW LEVEL SECURITY; ALTER TABLE rp_exception FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rp_exception USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON rp_exception TO hos_admin;
GRANT SELECT, INSERT ON rp_exception TO hos_app;
CREATE TRIGGER rp_exception_append_only BEFORE UPDATE OR DELETE ON rp_exception FOR EACH ROW EXECUTE FUNCTION prevent_mutation();
CREATE TRIGGER rp_exception_no_truncate BEFORE TRUNCATE ON rp_exception FOR EACH STATEMENT EXECUTE FUNCTION prevent_mutation();

-- ───────────── staff-assisted OTA cases ─────────────
-- Stay360 has no live connection to any OTA: each step at the OTA is done by a person in its extranet and recorded here with the OTA's reference.
-- An invalid-card case needs a genuine card failure and how it was found: an unpaid payment link is not one.
CREATE TABLE rp_case (
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  seq            integer NOT NULL,
  property_id    uuid NOT NULL,
  reservation_id uuid NOT NULL,
  kind           text NOT NULL CHECK (kind IN ('INVALID_CARD','OTA_CANCELLATION','OTA_NO_SHOW','CHARGEBACK')),
  source         text NOT NULL,
  status         text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','DONE','CLOSED')),
  card_failure   text CHECK (card_failure IN ('DECLINED_BY_ISSUER','EXPIRED','INVALID_NUMBER','INSUFFICIENT_FUNDS','CARD_NOT_ACCEPTED','AUTHENTICATION_FAILED')),
  validated_via  text CHECK (validated_via IN ('CARD_TERMINAL','PAYMENT_PROVIDER','OTA_CARD_TOOL')),
  evidence       text CHECK (length(evidence) <= 1000),                                -- what the terminal, provider or OTA tool said, in words; never card details
  amount_minor   bigint CHECK (amount_minor > 0),                                        -- a chargeback's amount
  reason         text CHECK (length(reason) <= 1000),
  wait_until     timestamptz,
  opened_by      uuid NOT NULL,
  opened_at      timestamptz NOT NULL DEFAULT now(),
  closed_at      timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, property_id, seq),
  FOREIGN KEY (tenant_id, reservation_id) REFERENCES reservation (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  CHECK ((status = 'OPEN') = (closed_at IS NULL)),
  CHECK (kind <> 'INVALID_CARD' OR (card_failure IS NOT NULL AND validated_via IS NOT NULL AND coalesce(length(btrim(evidence)), 0) >= 3)),
  CHECK (kind = 'INVALID_CARD' OR (card_failure IS NULL AND validated_via IS NULL)),
  CHECK (kind <> 'CHARGEBACK' OR amount_minor IS NOT NULL)
);
CREATE UNIQUE INDEX rp_case_one_open ON rp_case (tenant_id, reservation_id, kind) WHERE status = 'OPEN';
CREATE INDEX rp_case_open_idx ON rp_case (tenant_id, property_id) WHERE status = 'OPEN';
ALTER TABLE rp_case ENABLE ROW LEVEL SECURITY; ALTER TABLE rp_case FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rp_case USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON rp_case TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON rp_case TO hos_app;

CREATE TABLE rp_case_event (
  tenant_id  uuid NOT NULL REFERENCES tenant(id),
  id         uuid NOT NULL DEFAULT gen_random_uuid(),
  case_id    uuid NOT NULL,
  step       text NOT NULL CHECK (step ~ '^[A-Z_]{2,40}$'),
  outcome    text CHECK (outcome ~ '^[A-Z_]{2,40}$'),
  reference  text CHECK (length(reference) BETWEEN 2 AND 120),                        -- the OTA's or provider's own reference
  note       text CHECK (length(note) <= 1000),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, case_id) REFERENCES rp_case (tenant_id, id)
);
CREATE INDEX rp_case_event_case_idx ON rp_case_event (tenant_id, case_id, created_at);
ALTER TABLE rp_case_event ENABLE ROW LEVEL SECURITY; ALTER TABLE rp_case_event FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rp_case_event USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON rp_case_event TO hos_admin;
GRANT SELECT, INSERT ON rp_case_event TO hos_app;
CREATE TRIGGER rp_case_event_append_only BEFORE UPDATE OR DELETE ON rp_case_event FOR EACH ROW EXECUTE FUNCTION prevent_mutation();
CREATE TRIGGER rp_case_event_no_truncate BEFORE TRUNCATE ON rp_case_event FOR EACH STATEMENT EXECUTE FUNCTION prevent_mutation();

-- ───────────── rights ─────────────
INSERT INTO permission (key, description) VALUES
 ('revenue_protect.view', 'See which bookings need attention for their advance payment, and each booking''s payment status and terms'),
 ('revenue_protect.follow_up', 'Work the follow-up list: record calls and messages to guests about their advance'),
 ('revenue_protect.report', 'See the Revenue Protect dashboard and reports'),
 ('revenue_protect.manage', 'Set a branch''s follow-up, risk, no-show and OTA payment terms, and draft payment policies'),
 ('revenue_protect.policy_publish', 'Publish or retire a payment policy drafted by somebody else'),
 ('revenue_protect.exception', 'Waive a booking''s advance or give the guest more time'),
 ('revenue_protect.ota_case', 'Record what was done at an OTA for a booking: an invalid card, a cancellation, a no-show'),
 ('revenue_protect.ota_approve', 'Approve cancelling an OTA booking')
ON CONFLICT DO NOTHING;
