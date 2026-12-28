-- Phase 2 D9 slice 3: loyalty points spent, a catalogue of rewards, and rates sold to members only
-- (docs/opera-gap-analysis/03-phase-2-plan.md#d9).
--
--   loyalty_programme.point_value_minor   what one point is worth when it pays a bill, in the programme's currency; none: points do not pay bills
--   loyalty_reward                        the rewards a member can take for points (a dinner, a late check-out), at every branch or one
--   loyalty_points.reward_id / posting_id each points line spent (REDEEM) names what it bought: a reward, or the bill line it paid
--   loyalty_points.reverses_id            a line given back (REVERSAL) names the line it gives back; a line is given back once at most
--   rate_plan.audience 'MEMBER'           a rate sold only to members of the programme

ALTER TABLE loyalty_programme
  ADD COLUMN point_value_minor bigint CHECK (point_value_minor IS NULL OR point_value_minor BETWEEN 1 AND 100000);

CREATE TABLE loyalty_reward (
  tenant_id       uuid NOT NULL REFERENCES tenant(id),
  id              uuid NOT NULL DEFAULT gen_random_uuid(),
  name            text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 60),
  name_ur         text CHECK (name_ur IS NULL OR length(btrim(name_ur)) BETWEEN 1 AND 60),
  description     text CHECK (description IS NULL OR length(btrim(description)) BETWEEN 1 AND 300),
  description_ur  text CHECK (description_ur IS NULL OR length(btrim(description_ur)) BETWEEN 1 AND 300),
  points          integer NOT NULL CHECK (points BETWEEN 1 AND 10000000),
  property_id     uuid,                                                                 -- none: given at every branch
  active          boolean NOT NULL DEFAULT true,
  created_by      uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  version         integer NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES staff_user (tenant_id, id)
);

ALTER TABLE loyalty_points
  ADD COLUMN reward_id   uuid,
  ADD COLUMN posting_id  uuid,
  ADD COLUMN reverses_id uuid,
  ADD CONSTRAINT loyalty_points_reward_fk FOREIGN KEY (tenant_id, reward_id) REFERENCES loyalty_reward (tenant_id, id),
  ADD CONSTRAINT loyalty_points_posting_fk FOREIGN KEY (tenant_id, posting_id) REFERENCES folio_posting (tenant_id, id),
  ADD CONSTRAINT loyalty_points_reverses_fk FOREIGN KEY (tenant_id, reverses_id) REFERENCES loyalty_points (tenant_id, id),
  ADD CONSTRAINT loyalty_points_spent_on CHECK (kind <> 'REDEEM' OR (num_nonnulls(reward_id, posting_id) = 1 AND points < 0)),
  ADD CONSTRAINT loyalty_points_given_back CHECK ((kind = 'REVERSAL') = (reverses_id IS NOT NULL) AND (kind <> 'REVERSAL' OR (note IS NOT NULL AND created_by IS NOT NULL AND points > 0)));
CREATE UNIQUE INDEX loyalty_points_reversed_once ON loyalty_points (tenant_id, reverses_id) WHERE reverses_id IS NOT NULL;
CREATE UNIQUE INDEX loyalty_points_posting_once ON loyalty_points (tenant_id, posting_id) WHERE posting_id IS NOT NULL;
CREATE INDEX loyalty_points_day ON loyalty_points (tenant_id, created_at);                -- the activity report reads a period across every member

ALTER TABLE rate_plan DROP CONSTRAINT rate_plan_audience_check;
ALTER TABLE rate_plan ADD CONSTRAINT rate_plan_audience_check CHECK (audience IN ('PUBLIC','CORPORATE','AGENT','MEMBER'));

ALTER TABLE loyalty_reward ENABLE ROW LEVEL SECURITY;
ALTER TABLE loyalty_reward FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON loyalty_reward USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON loyalty_reward TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON loyalty_reward TO hos_app;

-- points used on a bill are booked as what the programme costs (Loyalty Points Redeemed, made on first use): its own key in the posting map
ALTER TABLE gl_posting_map DROP CONSTRAINT gl_posting_map_key_check;
ALTER TABLE gl_posting_map ADD CONSTRAINT gl_posting_map_key_check CHECK (key ~ '^(GUEST_LEDGER|ADVANCE|DUE_FROM|DUE_TO|SECURITY_DEPOSIT|COMMISSION_EXPENSE|COMMISSION_PAYABLE|CARD_FEE|CASH|PETTY|SHORTOVER|CARD|WALLET|BANK_TRANSFER|AR|BAD_DEBT|CREDIT_NOTE|OTA|TAX|WHT|LOYALTY|REV:[A-Z_]+|PAYACC:[0-9a-f-]{36})$');
