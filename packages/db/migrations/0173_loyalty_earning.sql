-- Phase 2 D9 slice 2 (docs/opera-gap-analysis/03-phase-2-plan.md#d9): earning points and qualifying for tiers (23.04, 23.05, 23.10, 23.12, 23.13).
--
-- The owner sets earning rules: points for each stay, for each night, or for each amount spent (on the room or on everything on the bill), at every
-- branch or at one. Each night a run counts the stays that ended at a branch whose day has closed: one row per member and booking (loyalty_stay), and
-- a line on the points history for each rule that applied. The same run moves members between tiers by what they stayed and spent over the last months.
-- Nothing is earned and no tier moves until the owner writes a rule or a qualification. Stays that end on or after the day a guest joined earn, and
-- a programme switched off earns nothing: stays that ended while it was off never do.

ALTER TABLE loyalty_programme
  ADD COLUMN qualify_months  integer NOT NULL DEFAULT 12 CHECK (qualify_months BETWEEN 1 AND 36),   -- how far back qualification looks
  ADD COLUMN earn_from       date,                                                                  -- stays that end on or after this day earn: the day it was last switched on
  ADD COLUMN last_run_on     date,                                                                  -- the day of the last nightly run, at the first branch
  ADD COLUMN last_run_at     timestamptz,
  ADD COLUMN last_run        jsonb;                                                                 -- what it did: {stays, points, up, down}
UPDATE loyalty_programme p SET earn_from = coalesce((SELECT max(business_date) FROM property x WHERE x.tenant_id = p.tenant_id AND x.status = 'LIVE'), current_date) WHERE active;
ALTER TABLE loyalty_programme ADD CHECK (NOT active OR earn_from IS NOT NULL);

-- The business date at the branch where they joined: stays that end on or after it earn.
ALTER TABLE loyalty_member ADD COLUMN joined_on date;
UPDATE loyalty_member m SET joined_on = (SELECT least(p.business_date, m.joined_at::date) FROM property p WHERE p.tenant_id = m.tenant_id AND p.id = m.joined_property_id);
ALTER TABLE loyalty_member ALTER COLUMN joined_on SET NOT NULL;
-- A membership closed when two profiles were merged (A4): its counted stays count for the one it was merged into.
ALTER TABLE loyalty_member ADD COLUMN merged_into uuid,
  ADD FOREIGN KEY (tenant_id, merged_into) REFERENCES loyalty_member (tenant_id, id),
  ADD CHECK (merged_into IS NULL OR (status = 'CLOSED' AND merged_into <> id));

-- What it takes to qualify for a tier: any one of these over the last qualify_months. A tier with none of them is given by hand only.
ALTER TABLE loyalty_tier
  ADD COLUMN qualify_nights       integer CHECK (qualify_nights IS NULL OR qualify_nights BETWEEN 1 AND 366),
  ADD COLUMN qualify_stays        integer CHECK (qualify_stays IS NULL OR qualify_stays BETWEEN 1 AND 366),
  ADD COLUMN qualify_spend_minor  bigint CHECK (qualify_spend_minor IS NULL OR qualify_spend_minor BETWEEN 100 AND 100000000000);

CREATE TABLE loyalty_earn_rule (
  tenant_id    uuid NOT NULL REFERENCES tenant(id),
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  name         text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 60),                  -- shown on the points history and the booking page
  name_ur      text CHECK (name_ur IS NULL OR length(btrim(name_ur)) BETWEEN 1 AND 60),
  basis        text NOT NULL CHECK (basis IN ('STAY','NIGHT','SPEND')),
  points       integer NOT NULL CHECK (points BETWEEN 1 AND 100000),                         -- for each stay, each night, or each per_minor spent
  per_minor    bigint CHECK (per_minor IS NULL OR per_minor BETWEEN 100 AND 10000000000),
  spend_on     text CHECK (spend_on IS NULL OR spend_on IN ('ROOM','ALL')),                  -- the room only, or everything on the bill
  property_id  uuid,                                                                         -- one branch only; none: every branch
  active       boolean NOT NULL DEFAULT true,
  created_by   uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  version      integer NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES staff_user (tenant_id, id),
  CHECK ((basis = 'SPEND') = (per_minor IS NOT NULL) AND (basis = 'SPEND') = (spend_on IS NOT NULL))
);

-- A stay counted for a member, once: what qualification adds up and what the points were earned on.
CREATE TABLE loyalty_stay (
  tenant_id       uuid NOT NULL REFERENCES tenant(id),
  id              uuid NOT NULL DEFAULT gen_random_uuid(),
  member_id       uuid NOT NULL,
  reservation_id  uuid NOT NULL,
  property_id     uuid NOT NULL,
  nights          integer NOT NULL CHECK (nights BETWEEN 0 AND 3660),
  spend_minor     bigint NOT NULL CHECK (spend_minor >= 0),                                  -- before tax; payments, deposits and money paid out are not spend
  room_minor      bigint NOT NULL CHECK (room_minor >= 0 AND room_minor <= spend_minor),
  currency        text NOT NULL,
  ended_on        date NOT NULL,                                                             -- the branch's business date of the last check-out
  points          integer NOT NULL CHECK (points >= 0),
  counted_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, member_id, reservation_id),
  FOREIGN KEY (tenant_id, member_id) REFERENCES loyalty_member (tenant_id, id),
  FOREIGN KEY (tenant_id, reservation_id) REFERENCES reservation (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id)
);
CREATE INDEX loyalty_stay_member ON loyalty_stay (tenant_id, member_id, ended_on);

ALTER TABLE loyalty_points
  ADD COLUMN stay_id  uuid,
  ADD COLUMN rule_id  uuid,
  ADD FOREIGN KEY (tenant_id, stay_id) REFERENCES loyalty_stay (tenant_id, id),
  ADD FOREIGN KEY (tenant_id, rule_id) REFERENCES loyalty_earn_rule (tenant_id, id),
  ADD CHECK (kind <> 'EARN' OR (stay_id IS NOT NULL AND rule_id IS NOT NULL));
CREATE UNIQUE INDEX loyalty_points_earned_once ON loyalty_points (tenant_id, stay_id, rule_id) WHERE kind = 'EARN';

-- The nightly run finds the stays that ended since it last looked.
CREATE INDEX reservation_room_checked_out_idx ON reservation_room (tenant_id, checked_out_business_date) WHERE checked_out_business_date IS NOT NULL;

-- QUALIFIED: the nights, stays and spend the run decided on, so the history can say why.
ALTER TABLE loyalty_tier_change ADD COLUMN basis jsonb;
ALTER TABLE loyalty_tier_change ADD CHECK (source <> 'QUALIFIED' OR basis IS NOT NULL);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['loyalty_earn_rule','loyalty_stay'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON loyalty_earn_rule TO hos_app;
GRANT SELECT, INSERT ON loyalty_stay TO hos_app;                                            -- counted once, never changed
