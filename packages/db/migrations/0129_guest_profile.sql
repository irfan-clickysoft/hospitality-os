-- 0129 Phase 1, work package A4 (docs/opera-gap-analysis/01-phase-1-plan.md): the guest profile.
--   preference_option   the business's list of preferences (pillow, floor, diet, room); a room preference can carry a rule that room choice uses (07.11, 07.12, 14.09)
--   guest_preference    a guest's chosen preferences
--   vip_level           VIP levels, each with an amenity for the room and an alert at arrival (07.13, 14.11)
--   guest_consent       consent kept apart for service and marketing, per channel (07.20)
--   guest_merge         a request to merge two profiles of the same person, done only when a second person approves (07.18, 07.19)

CREATE TABLE preference_option (
  tenant_id   uuid NOT NULL REFERENCES tenant(id),
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  category    text NOT NULL CHECK (category IN ('PILLOW','FLOOR','DIET','ROOM','OTHER')),
  code        text NOT NULL CHECK (code ~ '^[A-Z][A-Z0-9_]{1,29}$'),
  name        text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 60),
  name_ur     text CHECK (name_ur IS NULL OR length(btrim(name_ur)) BETWEEN 1 AND 60),
  room_match  text CHECK (room_match IN ('HIGH_FLOOR','LOW_FLOOR','NON_SMOKING','SMOKING','ACCESSIBLE','TWIN','DOUBLE','CONNECTING')),   -- what room choice looks for; none: a note for staff only
  active      boolean NOT NULL DEFAULT true,
  sort_order  integer NOT NULL DEFAULT 100,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, code)
);

CREATE TABLE guest_preference (
  tenant_id   uuid NOT NULL REFERENCES tenant(id),
  guest_id    uuid NOT NULL,
  option_id   uuid NOT NULL,
  note        text CHECK (note IS NULL OR length(note) <= 200),
  added_by    uuid NOT NULL,
  added_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, guest_id, option_id),
  FOREIGN KEY (tenant_id, guest_id) REFERENCES guest (tenant_id, id),
  FOREIGN KEY (tenant_id, option_id) REFERENCES preference_option (tenant_id, id)
);

CREATE TABLE vip_level (
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  code           text NOT NULL CHECK (code ~ '^[A-Z][A-Z0-9_]{1,29}$'),
  name           text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 60),
  name_ur        text CHECK (name_ur IS NULL OR length(btrim(name_ur)) BETWEEN 1 AND 60),
  rank           integer NOT NULL CHECK (rank BETWEEN 1 AND 9),              -- higher is more important; a merge keeps the higher
  amenity        text CHECK (amenity IS NULL OR length(amenity) <= 200),       -- put in the room before arrival: housekeeping gets it as a trace
  arrival_alert  text CHECK (arrival_alert IS NULL OR length(arrival_alert) <= 300),   -- pops up at check-in as a booking alert
  active         boolean NOT NULL DEFAULT true,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, code)
);

ALTER TABLE guest ADD COLUMN vip_level_id uuid, ADD COLUMN merged_into uuid, ADD COLUMN merged_at timestamptz,
  ADD CONSTRAINT guest_vip_level_fk FOREIGN KEY (tenant_id, vip_level_id) REFERENCES vip_level (tenant_id, id),
  ADD CONSTRAINT guest_merged_into_fk FOREIGN KEY (tenant_id, merged_into) REFERENCES guest (tenant_id, id),
  ADD CONSTRAINT guest_merged_check CHECK ((merged_into IS NULL) = (merged_at IS NULL) AND merged_into IS DISTINCT FROM id);

CREATE TABLE guest_consent (
  tenant_id    uuid NOT NULL REFERENCES tenant(id),
  guest_id     uuid NOT NULL,
  channel      text NOT NULL CHECK (channel IN ('WHATSAPP','EMAIL','SMS')),
  purpose      text NOT NULL CHECK (purpose IN ('SERVICE','MARKETING')),     -- SERVICE: about their own stay; MARKETING: offers and news
  granted      boolean NOT NULL,
  source       text NOT NULL CHECK (source IN ('ASKED_AT_DESK','GUEST_FORM','GUEST_REQUEST','PHONE')),
  recorded_by  uuid NOT NULL,
  recorded_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, guest_id, channel, purpose),
  FOREIGN KEY (tenant_id, guest_id) REFERENCES guest (tenant_id, id)
);

CREATE TABLE guest_merge (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  keep_id       uuid NOT NULL,
  merge_id      uuid NOT NULL,
  reason        text NOT NULL CHECK (length(btrim(reason)) BETWEEN 3 AND 300),
  status        text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','DONE','REJECTED')),
  requested_by  uuid NOT NULL,
  requested_at  timestamptz NOT NULL DEFAULT now(),
  decided_by    uuid,
  decided_at    timestamptz,
  decision_note text CHECK (decision_note IS NULL OR length(decision_note) <= 300),
  moved         jsonb,                                                      -- what moved across: bookings, bills and the rest, counted
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, keep_id) REFERENCES guest (tenant_id, id),
  FOREIGN KEY (tenant_id, merge_id) REFERENCES guest (tenant_id, id),
  CHECK (keep_id <> merge_id),
  CHECK ((status = 'PENDING') = (decided_at IS NULL) AND (decided_at IS NULL) = (decided_by IS NULL)),
  CHECK (decided_by IS DISTINCT FROM requested_by)                          -- the second person is never the one who asked
);
CREATE UNIQUE INDEX guest_merge_one_pending ON guest_merge (tenant_id, merge_id) WHERE status = 'PENDING';

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['preference_option','guest_preference','vip_level','guest_consent','guest_merge'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO hos_app', t);
  END LOOP;
END $$;
GRANT DELETE ON guest_preference TO hos_app;                                -- a preference taken off is gone; the audit log keeps the change

-- the standard lists for every business there already is (new businesses get them when they are set up)
INSERT INTO preference_option (tenant_id, category, code, name, name_ur, room_match, sort_order)
SELECT t.id, v.category, v.code, v.name, v.name_ur, v.room_match, v.sort_order FROM tenant t CROSS JOIN (VALUES
  ('PILLOW', 'SOFT_PILLOW', 'Soft pillow', 'نرم تکیہ', NULL, 10), ('PILLOW', 'FIRM_PILLOW', 'Firm pillow', 'سخت تکیہ', NULL, 20), ('PILLOW', 'EXTRA_PILLOW', 'Extra pillow', 'اضافی تکیہ', NULL, 30),
  ('FLOOR', 'HIGH_FLOOR', 'High floor', 'اوپر کی منزل', 'HIGH_FLOOR', 40), ('FLOOR', 'LOW_FLOOR', 'Low floor', 'نیچے کی منزل', 'LOW_FLOOR', 50),
  ('DIET', 'VEGETARIAN', 'Vegetarian', 'سبزی خور', NULL, 60), ('DIET', 'LESS_SPICY', 'Less spicy food', 'کم مرچ والا کھانا', NULL, 70), ('DIET', 'DIABETIC', 'Diabetic (no sugar)', 'شوگر کے مریض (بغیر چینی)', NULL, 80), ('DIET', 'NUT_ALLERGY', 'Nut allergy', 'میوے سے الرجی', NULL, 90),
  ('ROOM', 'NON_SMOKING', 'Non-smoking room', 'سگریٹ نوشی سے پاک کمرہ', 'NON_SMOKING', 100), ('ROOM', 'TWIN_BEDS', 'Twin beds', 'دو الگ بستر', 'TWIN', 110), ('ROOM', 'DOUBLE_BED', 'Double bed', 'ڈبل بیڈ', 'DOUBLE', 120),
  ('ROOM', 'ACCESSIBLE', 'Accessible room', 'معذور افراد کے لیے موزوں کمرہ', 'ACCESSIBLE', 130), ('ROOM', 'CONNECTING', 'Connecting rooms', 'ملحقہ کمرے', 'CONNECTING', 140), ('ROOM', 'QUIET_ROOM', 'Quiet room', 'پرسکون کمرہ', NULL, 150)
) AS v(category, code, name, name_ur, room_match, sort_order);

INSERT INTO vip_level (tenant_id, code, name, name_ur, rank, amenity, arrival_alert)
SELECT t.id, v.code, v.name, v.name_ur, v.rank, v.amenity, v.arrival_alert FROM tenant t CROSS JOIN (VALUES
  ('REGULAR', 'Regular guest', 'مستقل مہمان', 1, 'Welcome note in the room', NULL),
  ('VIP', 'VIP', 'وی آئی پی', 2, 'Fruit basket and welcome note', 'VIP arriving: tell the duty manager'),
  ('VVIP', 'VVIP', 'وی وی آئی پی', 3, 'Flowers, fruit basket and welcome card', 'VVIP arriving: the general manager greets the guest')
) AS v(code, name, name_ur, rank, amenity, arrival_alert);

-- a guest already marked VIP keeps it, at the VIP level
UPDATE guest g SET vip_level_id = l.id FROM vip_level l WHERE l.tenant_id = g.tenant_id AND l.code = 'VIP' AND g.vip;
