-- 0202 Revenue manager (Phase 3 G7, register 31.06). Stay360 works out a price for each room type and night of the next 90 days by fixed rules from the
-- hotel's own records (apps/api/src/rates/suggestions.ts). Suggestions themselves are worked out when asked for and not kept. What is kept here is each decision of a
-- manager with the right to approve rate changes: accepted, accepted at another price, or turned down. A price changes only when such a decision is written.

CREATE TABLE rate_suggestion_decision (
  tenant_id       uuid NOT NULL REFERENCES tenant(id),
  id              uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id     uuid NOT NULL,
  rate_plan_id    uuid NOT NULL,
  room_type_id    uuid NOT NULL,
  business_date   date NOT NULL,                                        -- the night
  decision        text NOT NULL CHECK (decision IN ('ACCEPTED','CHANGED','TURNED_DOWN')),
  usual_minor     bigint NOT NULL CHECK (usual_minor > 0),              -- the hotel's own price for the night, before any suggestion moved it
  before_minor    bigint NOT NULL CHECK (before_minor > 0),             -- the price when it was decided
  suggested_minor bigint NOT NULL CHECK (suggested_minor > 0),
  final_minor     bigint CHECK (final_minor > 0),                       -- the price it was set to; empty when turned down
  reasons         jsonb NOT NULL,                                       -- what the suggestion rested on, with its figures as they were
  note            text CHECK (length(note) BETWEEN 1 AND 300),
  decided_by      uuid NOT NULL,
  decided_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id, rate_plan_id) REFERENCES rate_plan (tenant_id, property_id, id),
  FOREIGN KEY (tenant_id, property_id, room_type_id) REFERENCES room_type (tenant_id, property_id, id),
  FOREIGN KEY (tenant_id, decided_by) REFERENCES staff_user (tenant_id, id),
  CHECK ((decision = 'TURNED_DOWN') = (final_minor IS NULL)),
  CHECK (decision <> 'ACCEPTED' OR final_minor = suggested_minor)
);
CREATE INDEX rate_suggestion_decision_night ON rate_suggestion_decision (tenant_id, property_id, business_date, decided_at DESC);

ALTER TABLE rate_suggestion_decision ENABLE ROW LEVEL SECURITY;
ALTER TABLE rate_suggestion_decision FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON rate_suggestion_decision USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON rate_suggestion_decision TO hos_admin;
GRANT SELECT, INSERT ON rate_suggestion_decision TO hos_app;             -- a decision is never changed; a later one follows it
