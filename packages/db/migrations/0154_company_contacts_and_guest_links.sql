-- Phase 2, work package D2, slice 1: several contacts per company, each with roles (07.05, 11.12), and links between profiles: a guest who works for a
-- company, and guests who are family (07.17). A link shows on both profiles. The company's one contact so far becomes its first contact, for bookings
-- and bills; the old columns stay as they are, so nothing that reads them changes.

CREATE TABLE company_contact (
  tenant_id    uuid NOT NULL REFERENCES tenant(id),
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  company_id   uuid NOT NULL,
  full_name    text NOT NULL CHECK (length(full_name) BETWEEN 2 AND 120),
  job_title    text CHECK (job_title IS NULL OR length(job_title) <= 80),
  roles        text[] NOT NULL CHECK (cardinality(roles) BETWEEN 1 AND 3 AND roles <@ ARRAY['BOOKINGS', 'BILLS', 'SALES']::text[]),
  phone        text CHECK (phone IS NULL OR length(phone) <= 40),
  email        text CHECK (email IS NULL OR length(email) <= 160),
  note         text CHECK (note IS NULL OR length(note) <= 300),
  created_by   uuid,
  created_at   timestamptz NOT NULL DEFAULT now(),
  archived_at  timestamptz,
  version      integer NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES company (tenant_id, id),
  CHECK (phone IS NOT NULL OR email IS NOT NULL)
);
CREATE INDEX company_contact_company ON company_contact (tenant_id, company_id) WHERE archived_at IS NULL;
ALTER TABLE company_contact ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_contact FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_contact USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON company_contact TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON company_contact TO hos_app;

INSERT INTO company_contact (tenant_id, company_id, full_name, roles, phone, email, created_at)
SELECT tenant_id, id, contact_name, ARRAY['BOOKINGS', 'BILLS'], contact_phone, contact_email, created_at FROM company
WHERE contact_name IS NOT NULL AND length(contact_name) BETWEEN 2 AND 120 AND (contact_phone IS NOT NULL OR contact_email IS NOT NULL);

CREATE TABLE guest_link (
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  guest_id       uuid NOT NULL,
  kind           text NOT NULL CHECK (kind IN ('WORKS_FOR', 'FAMILY')),
  company_id     uuid,
  other_guest_id uuid,
  relation       text CHECK (relation IS NULL OR length(relation) BETWEEN 2 AND 40),   -- "spouse", "son", "Finance manager": as the desk writes it
  created_by     uuid,
  created_at     timestamptz NOT NULL DEFAULT now(),
  removed_by     uuid,
  removed_at     timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, guest_id) REFERENCES guest (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES company (tenant_id, id),
  FOREIGN KEY (tenant_id, other_guest_id) REFERENCES guest (tenant_id, id),
  CHECK ((kind = 'WORKS_FOR' AND company_id IS NOT NULL AND other_guest_id IS NULL) OR (kind = 'FAMILY' AND other_guest_id IS NOT NULL AND company_id IS NULL AND other_guest_id <> guest_id)),
  CHECK ((removed_at IS NULL) = (removed_by IS NULL))
);
CREATE UNIQUE INDEX guest_link_company_uq ON guest_link (tenant_id, guest_id, company_id) WHERE kind = 'WORKS_FOR' AND removed_at IS NULL;
CREATE UNIQUE INDEX guest_link_family_uq ON guest_link (tenant_id, least(guest_id, other_guest_id), greatest(guest_id, other_guest_id)) WHERE kind = 'FAMILY' AND removed_at IS NULL;
CREATE INDEX guest_link_other ON guest_link (tenant_id, other_guest_id) WHERE removed_at IS NULL;
CREATE INDEX guest_link_company ON guest_link (tenant_id, company_id) WHERE removed_at IS NULL;
ALTER TABLE guest_link ENABLE ROW LEVEL SECURITY;
ALTER TABLE guest_link FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON guest_link USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON guest_link TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON guest_link TO hos_app;
