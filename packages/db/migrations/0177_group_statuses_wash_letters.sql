-- 0177 Phase 2, D10 slice 3 (docs/opera-gap-analysis/03-phase-2-plan.md): group blocks follow the business's own statuses, give rooms back on a
-- wash schedule before the cut-off, and send letters written from templates each branch can edit.
--   group_block_status        the statuses a group goes through, set by the business (inquiry, tentative, definite and lost to start with):
--                             which of them hold the rooms out of sale, which one means the business was lost, and which one a new group starts in (19.22)
--   reservation_group         the group's status, whether its rooms are out of sale now, when and by whom the status last changed, and why it was lost
--   group_wash                dates before the cut-off on which a share of the rooms nobody has taken yet goes back on sale (19.20)
--   group_letter_template     a branch's own wording of its group confirmation, rooming-list request and invoice letter (19.24)
--   group_letter              each letter made for a group: what it said, kept as it was sent, with its private link's views

CREATE TABLE group_block_status (
  tenant_id    uuid NOT NULL REFERENCES tenant(id),
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  code         text NOT NULL CHECK (code ~ '^[A-Z][A-Z0-9_]{1,29}$'),
  name         text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 40),
  name_ur      text CHECK (name_ur IS NULL OR length(btrim(name_ur)) BETWEEN 1 AND 60),
  holds_rooms  boolean NOT NULL,                    -- a group in this status keeps its rooms out of general sale, and can take bookings
  lost         boolean NOT NULL DEFAULT false,      -- the business went elsewhere: nothing is held and no booking can be made
  is_default   boolean NOT NULL DEFAULT false,      -- the status a new group starts in, unless the desk chooses another
  active       boolean NOT NULL DEFAULT true,
  sort_order   integer NOT NULL DEFAULT 100 CHECK (sort_order BETWEEN 0 AND 10000),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, code),
  CHECK (NOT (lost AND holds_rooms)),
  CHECK (NOT (is_default AND (lost OR NOT active)))
);
CREATE UNIQUE INDEX group_block_status_name_uq ON group_block_status (tenant_id, lower(btrim(name)));
CREATE UNIQUE INDEX group_block_status_default_uq ON group_block_status (tenant_id) WHERE is_default;

-- The standard statuses for every business that exists now (new ones get them when they are created). Definite holds rooms and is where a
-- new group starts, as every group has done until now.
INSERT INTO group_block_status (tenant_id, code, name, name_ur, holds_rooms, lost, is_default, sort_order)
SELECT t.id, s.code, s.name, s.name_ur, s.holds, s.lost, s.dflt, s.ord FROM tenant t CROSS JOIN (VALUES
  ('INQUIRY', 'Inquiry', 'انکوائری', false, false, false, 10),
  ('TENTATIVE', 'Tentative', 'عارضی', true, false, false, 20),
  ('DEFINITE', 'Definite', 'حتمی', true, false, true, 30),
  ('LOST', 'Lost', 'نہیں ملا', false, true, false, 40)
) AS s(code, name, name_ur, holds, lost, dflt, ord)
ON CONFLICT DO NOTHING;

ALTER TABLE reservation_group
  ADD COLUMN block_status_id   uuid,
  ADD COLUMN holds_rooms       boolean NOT NULL DEFAULT true,
  ADD COLUMN status_changed_at timestamptz,
  ADD COLUMN status_changed_by uuid,
  ADD COLUMN lost_reason       text CHECK (lost_reason IS NULL OR length(btrim(lost_reason)) BETWEEN 3 AND 300),
  ADD CONSTRAINT reservation_group_block_status_fk FOREIGN KEY (tenant_id, block_status_id) REFERENCES group_block_status (tenant_id, id);
UPDATE reservation_group g SET block_status_id = s.id FROM group_block_status s WHERE s.tenant_id = g.tenant_id AND s.code = 'DEFINITE';

CREATE TABLE group_wash (
  tenant_id   uuid NOT NULL REFERENCES tenant(id),
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  group_id    uuid NOT NULL,
  wash_on     date NOT NULL,                          -- at the end of this business day, the share goes back on sale
  pct         smallint NOT NULL CHECK (pct BETWEEN 1 AND 100),   -- share of the rooms not yet taken, night by night
  created_by  uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  done_at     timestamptz,
  released    integer CHECK (released IS NULL OR released >= 0),  -- room-nights it gave back
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, group_id, wash_on),
  FOREIGN KEY (tenant_id, group_id) REFERENCES reservation_group (tenant_id, id),
  CHECK ((done_at IS NULL) = (released IS NULL))
);
CREATE INDEX group_wash_due_idx ON group_wash (tenant_id, wash_on) WHERE done_at IS NULL;

CREATE TABLE group_letter_template (
  tenant_id   uuid NOT NULL REFERENCES tenant(id),
  property_id uuid NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('CONFIRMATION','ROOMING_LIST','INVOICE')),
  subject     text NOT NULL CHECK (length(btrim(subject)) BETWEEN 1 AND 200 AND subject !~ '[\r\n]'),
  body        text NOT NULL CHECK (length(btrim(body)) BETWEEN 10 AND 4000),
  updated_by  uuid,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, property_id, kind),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id)
);

CREATE TABLE group_letter (
  tenant_id   uuid NOT NULL REFERENCES tenant(id),
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  seq         integer NOT NULL CHECK (seq > 0),
  property_id uuid NOT NULL,
  group_id    uuid NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('CONFIRMATION','ROOMING_LIST','INVOICE')),
  subject     text NOT NULL CHECK (length(subject) BETWEEN 1 AND 200),
  text        text NOT NULL CHECK (length(text) BETWEEN 1 AND 8000),   -- the letter as plain text, for the message that sends it
  data        jsonb NOT NULL,                                          -- what the printed letter shows: its paragraphs and the rooms, dates and amounts
  created_by  uuid NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  views       integer NOT NULL DEFAULT 0,
  viewed_at   timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, seq),
  FOREIGN KEY (tenant_id, group_id) REFERENCES reservation_group (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id)
);
CREATE INDEX group_letter_group_idx ON group_letter (tenant_id, group_id, created_at);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['group_block_status','group_wash','group_letter_template','group_letter'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO hos_app', t);
  END LOOP;
END $$;
GRANT DELETE ON group_wash, group_letter_template TO hos_app;     -- a wash step not yet done can be taken off; a branch can go back to the standard wording

-- the letter's private link, and its e-mail
ALTER TABLE document_link DROP CONSTRAINT document_link_kind_check;
ALTER TABLE document_link ADD CONSTRAINT document_link_kind_check CHECK (kind IN ('PAYMENT','STATEMENT','ORDER','INVOICE','COMPANY_STATEMENT','QUOTATION','RATE_PROPOSAL','GROUP_LETTER'));
ALTER TABLE email_message DROP CONSTRAINT email_message_purpose_check;
ALTER TABLE email_message ADD CONSTRAINT email_message_purpose_check CHECK (purpose IN ('GUEST','COMPANY','QUOTATION','PROPOSAL','REPORT','BRIEF','DIGEST','SIGN_IN','NIGHT_RUN','GROUP'));
