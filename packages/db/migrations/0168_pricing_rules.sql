-- 0168 Phase 2 D6 slice 1: pricing rules that move a rate with the hotel's occupancy and with the length of the stay.
-- A rule changes the room charge of a night by a percentage or an amount: an occupancy rule when the share of rooms sold that night has reached its
-- threshold, a length-of-stay rule when the stay has at least its number of nights. Of the rules of one kind that are reached, the one with the highest
-- threshold applies, so rules make a ladder (0% −10%, 50% none, 80% +15%). Occupancy applies first, then length of stay.
-- A rule is written as a draft and goes live only when a different person with the right to approve rate changes approves it, as seasons do (0029);
-- a live rule is never edited, only switched off, so the price a booking was quoted can always be traced to the rule as it was.

CREATE TABLE pricing_rule (
  tenant_id        uuid NOT NULL REFERENCES tenant(id),
  id               uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id      uuid NOT NULL,
  name             text NOT NULL CHECK (length(name) BETWEEN 2 AND 80),
  kind             text NOT NULL CHECK (kind IN ('OCCUPANCY','LENGTH_OF_STAY')),
  threshold        integer NOT NULL,                                               -- OCCUPANCY: percent of rooms sold, 0–100; LENGTH_OF_STAY: nights, 2–90
  adjust_type      text NOT NULL CHECK (adjust_type IN ('PERCENT','FIXED')),
  adjust_bp        integer,                                                        -- PERCENT: basis points, −90% to +300%
  adjust_minor     bigint,                                                         -- FIXED: an amount per night in minor units, up or down
  plan_ids         uuid[] NOT NULL DEFAULT '{}',                                   -- the rate plans it moves; none listed: every public rate (not the rates contracted with a company or agent)
  valid_from       date,                                                           -- the nights it covers, inclusive; open-ended when empty
  valid_to         date,
  status           text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','ACTIVE','OFF')),
  created_by       uuid NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  approved_by      uuid,
  approved_at      timestamptz,
  off_by           uuid,
  off_at           timestamptz,
  off_reason       text CHECK (off_reason IS NULL OR length(off_reason) BETWEEN 3 AND 300),
  version          integer NOT NULL DEFAULT 1,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES staff_user (tenant_id, id),
  FOREIGN KEY (tenant_id, approved_by) REFERENCES staff_user (tenant_id, id),
  FOREIGN KEY (tenant_id, off_by) REFERENCES staff_user (tenant_id, id),
  CONSTRAINT pricing_rule_threshold_ok CHECK ((kind = 'OCCUPANCY' AND threshold BETWEEN 0 AND 100) OR (kind = 'LENGTH_OF_STAY' AND threshold BETWEEN 2 AND 90)),
  CONSTRAINT pricing_rule_adjust_ok CHECK ((adjust_type = 'PERCENT' AND adjust_bp BETWEEN -9000 AND 30000 AND adjust_bp <> 0 AND adjust_minor IS NULL)
                                        OR (adjust_type = 'FIXED' AND adjust_minor IS NOT NULL AND adjust_minor <> 0 AND adjust_bp IS NULL)),
  CONSTRAINT pricing_rule_dates_ok CHECK (valid_to IS NULL OR valid_from IS NULL OR valid_to >= valid_from),
  CONSTRAINT pricing_rule_approved_ok CHECK ((status <> 'ACTIVE' OR approved_by IS NOT NULL) AND (approved_by IS NULL OR approved_by <> created_by)),
  CONSTRAINT pricing_rule_off_ok CHECK ((status = 'OFF') = (off_by IS NOT NULL))
);
CREATE INDEX pricing_rule_live ON pricing_rule (tenant_id, property_id) WHERE status = 'ACTIVE';

ALTER TABLE pricing_rule ENABLE ROW LEVEL SECURITY;
ALTER TABLE pricing_rule FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON pricing_rule USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON pricing_rule TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON pricing_rule TO hos_app;
