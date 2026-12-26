-- 0128 The guest page in Urdu: the Urdu a hotel has for the texts it typed in English (rules, terms, rooms, common areas, meal times).
-- One row for each line of text, found by its English words. So a line is translated once for every branch that uses it,
-- and when the English is changed the old Urdu no longer matches: the guest sees the new English, never Urdu that says something else.
CREATE TABLE guest_text_urdu (
  tenant_id   uuid NOT NULL REFERENCES tenant(id),
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  english     text NOT NULL CHECK (length(btrim(english)) BETWEEN 1 AND 20000),
  english_md5 text NOT NULL GENERATED ALWAYS AS (md5(english)) STORED,       -- a term can be longer than an index entry may be
  urdu        text NOT NULL CHECK (length(btrim(urdu)) BETWEEN 1 AND 20000),
  updated_by  uuid NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, english_md5)
);
ALTER TABLE guest_text_urdu ENABLE ROW LEVEL SECURITY; ALTER TABLE guest_text_urdu FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON guest_text_urdu USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON guest_text_urdu TO hos_admin;
GRANT SELECT, INSERT, UPDATE, DELETE ON guest_text_urdu TO hos_app;
