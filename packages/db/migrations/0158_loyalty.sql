-- 0158 Phase 2 D9 slice 1: the loyalty programme (docs/opera-gap-analysis/03-phase-2-plan.md#d9).
--   loyalty_programme    one per business, shared by every branch; off until the owner switches it on (23.01, 27.13)
--   loyalty_tier         its tiers, 1 being where every member starts, each with what its members get (23.04, 23.09)
--   loyalty_member       a guest's membership and its number, recognised at every branch (23.02, 23.03, 23.14, 07.14)
--   loyalty_tier_change  every change of a member's tier, and why
--   loyalty_points       every movement of a member's points; never changed or removed: a mistake is put right by another line (23.11)
-- A guest has one membership. When two profiles of the same person are merged, the membership follows the kept profile, and where both were
-- members the points of the one merged away move across and its membership is closed.

CREATE TABLE loyalty_programme (
  tenant_id        uuid PRIMARY KEY REFERENCES tenant(id),
  name             text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 60),
  name_ur          text CHECK (name_ur IS NULL OR length(btrim(name_ur)) BETWEEN 1 AND 60),
  active           boolean NOT NULL DEFAULT false,                                     -- off: nobody joins and nothing is shown to staff or guests
  number_prefix    text NOT NULL DEFAULT 'M' CHECK (number_prefix ~ '^[A-Z]{1,4}$'),  -- member numbers are the prefix, six digits and a check digit
  last_number      integer NOT NULL DEFAULT 0 CHECK (last_number BETWEEN 0 AND 999999),
  guest_page_join  boolean NOT NULL DEFAULT false,                                     -- guests may join on their booking page
  terms            text CHECK (terms IS NULL OR length(terms) <= 2000),               -- what a guest agrees to when they join
  terms_ur         text CHECK (terms_ur IS NULL OR length(terms_ur) <= 2000),
  updated_by       uuid NOT NULL,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  version          integer NOT NULL DEFAULT 1,
  FOREIGN KEY (tenant_id, updated_by) REFERENCES staff_user (tenant_id, id)
);

CREATE TABLE loyalty_tier (
  tenant_id   uuid NOT NULL REFERENCES tenant(id),
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  code        text NOT NULL CHECK (code ~ '^[A-Z][A-Z0-9_]{1,29}$'),
  name        text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 40),
  name_ur     text CHECK (name_ur IS NULL OR length(btrim(name_ur)) BETWEEN 1 AND 40),
  rank        integer NOT NULL CHECK (rank BETWEEN 1 AND 9),                           -- 1: where every member starts; higher is better
  benefits    jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(benefits) = 'array' AND jsonb_array_length(benefits) <= 8),   -- [{en, ur}]: shown to the desk and the guest
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  version     integer NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, code)
);
CREATE UNIQUE INDEX loyalty_tier_rank_uq ON loyalty_tier (tenant_id, rank) WHERE active;

CREATE TABLE loyalty_member (
  tenant_id              uuid NOT NULL REFERENCES tenant(id),
  id                     uuid NOT NULL DEFAULT gen_random_uuid(),
  guest_id               uuid NOT NULL,
  member_no              text NOT NULL CHECK (member_no ~ '^[A-Z]{1,4}[0-9]{7}$'),
  tier_id                uuid NOT NULL,
  tier_since             date NOT NULL,
  status                 text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','CLOSED')),
  joined_via             text NOT NULL CHECK (joined_via IN ('DESK','GUEST_PAGE')),
  joined_at              timestamptz NOT NULL DEFAULT now(),
  joined_by              uuid,                                                          -- the staff member; none when the guest joined on their booking page
  joined_property_id     uuid NOT NULL,                                                 -- the branch where they joined
  joined_reservation_id  uuid,                                                          -- the booking whose page they joined on
  closed_at              timestamptz,
  closed_by              uuid,
  closed_reason          text CHECK (closed_reason IS NULL OR length(btrim(closed_reason)) BETWEEN 3 AND 300),
  version                integer NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, member_no),
  FOREIGN KEY (tenant_id, guest_id) REFERENCES guest (tenant_id, id),
  FOREIGN KEY (tenant_id, tier_id) REFERENCES loyalty_tier (tenant_id, id),
  FOREIGN KEY (tenant_id, joined_property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, joined_reservation_id) REFERENCES reservation (tenant_id, id),
  FOREIGN KEY (tenant_id, joined_by) REFERENCES staff_user (tenant_id, id),
  FOREIGN KEY (tenant_id, closed_by) REFERENCES staff_user (tenant_id, id),
  CHECK ((joined_via = 'DESK') = (joined_by IS NOT NULL)),
  CHECK ((joined_via = 'GUEST_PAGE') = (joined_reservation_id IS NOT NULL)),
  CHECK ((status = 'CLOSED') = (closed_at IS NOT NULL) AND (closed_at IS NULL) = (closed_by IS NULL) AND (closed_at IS NULL) = (closed_reason IS NULL))
);
CREATE UNIQUE INDEX loyalty_member_guest_uq ON loyalty_member (tenant_id, guest_id);
CREATE INDEX loyalty_member_tier_idx ON loyalty_member (tenant_id, tier_id);

CREATE TABLE loyalty_tier_change (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  member_id     uuid NOT NULL,
  from_tier_id  uuid,                                                                   -- none when they joined
  to_tier_id    uuid NOT NULL,
  source        text NOT NULL CHECK (source IN ('JOINED','BY_HAND','QUALIFIED','MERGED')),
  reason        text CHECK (reason IS NULL OR length(btrim(reason)) BETWEEN 3 AND 300),
  changed_by    uuid,                                                                   -- none when the guest joined on their page or a nightly run changed it
  changed_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, member_id) REFERENCES loyalty_member (tenant_id, id),
  FOREIGN KEY (tenant_id, from_tier_id) REFERENCES loyalty_tier (tenant_id, id),
  FOREIGN KEY (tenant_id, to_tier_id) REFERENCES loyalty_tier (tenant_id, id),
  FOREIGN KEY (tenant_id, changed_by) REFERENCES staff_user (tenant_id, id),
  CHECK (source <> 'BY_HAND' OR (reason IS NOT NULL AND changed_by IS NOT NULL))
);
CREATE INDEX loyalty_tier_change_member ON loyalty_tier_change (tenant_id, member_id, changed_at);

CREATE TABLE loyalty_points (
  tenant_id       uuid NOT NULL REFERENCES tenant(id),
  id              uuid NOT NULL DEFAULT gen_random_uuid(),
  member_id       uuid NOT NULL,
  kind            text NOT NULL CHECK (kind IN ('EARN','REDEEM','ADJUST','MERGE','REVERSAL','EXPIRE')),
  points          integer NOT NULL CHECK (points <> 0 AND points BETWEEN -10000000 AND 10000000),
  note            text CHECK (note IS NULL OR length(btrim(note)) BETWEEN 3 AND 300),
  property_id     uuid,                                                                 -- the branch it happened at
  reservation_id  uuid,                                                                 -- the stay it was earned on or paid
  from_member_id  uuid,                                                                 -- MERGE: the membership the points came from
  created_by      uuid,                                                                 -- none when the system made it
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, member_id) REFERENCES loyalty_member (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, reservation_id) REFERENCES reservation (tenant_id, id),
  FOREIGN KEY (tenant_id, from_member_id) REFERENCES loyalty_member (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES staff_user (tenant_id, id),
  CHECK (kind <> 'ADJUST' OR (note IS NOT NULL AND created_by IS NOT NULL)),
  CHECK ((kind = 'MERGE') = (from_member_id IS NOT NULL))
);
CREATE INDEX loyalty_points_member ON loyalty_points (tenant_id, member_id, created_at);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['loyalty_programme','loyalty_tier','loyalty_member','loyalty_tier_change','loyalty_points'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON loyalty_programme, loyalty_tier, loyalty_member TO hos_app;
GRANT SELECT, INSERT ON loyalty_tier_change, loyalty_points TO hos_app;            -- the history: never changed or removed

INSERT INTO permission (key, description) VALUES
  ('loyalty.manage', 'Set up the loyalty programme for every branch: switch it on or off, its tiers and their benefits; change a member''s tier and close or reopen a membership, with a reason'),
  ('loyalty.adjust', 'Add or take away a loyalty member''s points by hand, with a reason')
ON CONFLICT (key) DO NOTHING;
