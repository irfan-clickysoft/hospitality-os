-- 0107 What each branch has for its guests, and pictures of it all.
-- Branches differ: one has a study corner and a small library, another a meeting room for ten. Each branch keeps its own list of common areas and features, shown on its guests' booking page.
CREATE TABLE property_feature (
  tenant_id    uuid NOT NULL,
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id  uuid NOT NULL,
  name         text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 80),
  name_ur      text CHECK (name_ur IS NULL OR length(name_ur) <= 80),
  description  text CHECK (description IS NULL OR length(description) <= 600),
  capacity     integer CHECK (capacity IS NULL OR capacity BETWEEN 1 AND 2000),      -- how many people it takes ("meeting room for 10")
  hours        text CHECK (hours IS NULL OR length(hours) <= 80),                    -- in words: "8 AM to 10 PM"
  shown        boolean NOT NULL DEFAULT true,                                        -- false: kept, but not on the guest's page
  sort_order   integer NOT NULL DEFAULT 0,
  version      integer NOT NULL DEFAULT 1,
  created_by   uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, property_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id)
);
CREATE UNIQUE INDEX property_feature_name_uq ON property_feature (tenant_id, property_id, lower(btrim(name)));

-- A room can differ from others of its type: its own size and words (its beds were there already). Empty means "as its type".
ALTER TABLE room ADD COLUMN size_sqm numeric(7,2) CHECK (size_sqm IS NULL OR size_sqm > 0);
ALTER TABLE room ADD COLUMN description text CHECK (description IS NULL OR length(description) <= 2000);

-- Pictures and videos of a common area (feature_id), of one room (room_id), or of the branch itself (neither). Room types keep theirs in room_type_media. The file lives on the media volume, as those do.
CREATE TABLE property_media (
  tenant_id    uuid NOT NULL,
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id  uuid NOT NULL,
  feature_id   uuid,
  room_id      uuid,
  kind         text NOT NULL CHECK (kind IN ('IMAGE','VIDEO')),
  file_name    text NOT NULL CHECK (file_name ~ '^[0-9a-f]{32}\.(jpg|png|webp|mp4|webm)$'),
  content_type text NOT NULL,
  size_bytes   bigint NOT NULL CHECK (size_bytes > 0),
  caption      text CHECK (caption IS NULL OR length(caption) <= 160),
  sort_order   integer NOT NULL DEFAULT 0,
  uploaded_by  uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (file_name),
  CHECK (num_nonnulls(feature_id, room_id) <= 1),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id, feature_id) REFERENCES property_feature (tenant_id, property_id, id),
  FOREIGN KEY (tenant_id, property_id, room_id) REFERENCES room (tenant_id, property_id, id)
);
CREATE INDEX property_media_idx ON property_media (tenant_id, property_id, sort_order);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['property_feature','property_media'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO hos_app', t);
  END LOOP;
END $$;
