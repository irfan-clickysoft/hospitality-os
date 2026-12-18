-- 0088 The voice agent (an outside app such as Vapi) reads public guest information through the MCP server and can leave a callback request.
-- A connection is approved by an owner or GM, limited to chosen branches and scopes; its keys and tokens are stored only as hashes.
INSERT INTO permission (key, description) VALUES ('integration.manage', 'Connect outside apps (such as the voice agent) to the business, choose what they may read, and disconnect them') ON CONFLICT (key) DO NOTHING;

CREATE TABLE integration_connection (
  tenant_id    uuid NOT NULL REFERENCES tenant(id),
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  name         text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 80),
  kind         text NOT NULL CHECK (kind IN ('KEY','OAUTH')),
  client_id    text,
  property_ids uuid[] NOT NULL CHECK (cardinality(property_ids) BETWEEN 1 AND 50),
  scopes       text[] NOT NULL CHECK (cardinality(scopes) >= 1 AND scopes <@ ARRAY['guest_info.read','callback.write']::text[]),
  approved_by  uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  revoked_at   timestamptz,
  revoked_by   uuid,
  last_used_at timestamptz,
  calls        integer NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, approved_by) REFERENCES staff_user (tenant_id, id),
  FOREIGN KEY (tenant_id, revoked_by) REFERENCES staff_user (tenant_id, id)
);
CREATE TABLE integration_token (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  connection_id uuid NOT NULL,
  kind          text NOT NULL CHECK (kind IN ('KEY','ACCESS','REFRESH')),
  token_hash    bytea NOT NULL UNIQUE,
  family        uuid,
  expires_at    timestamptz,
  used_at       timestamptz,
  revoked_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, connection_id) REFERENCES integration_connection (tenant_id, id)
);
CREATE INDEX integration_token_conn ON integration_token (tenant_id, connection_id);
CREATE TABLE integration_call (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  connection_id uuid NOT NULL,
  tool          text NOT NULL CHECK (length(tool) <= 60),
  property_id   uuid,
  ok            boolean NOT NULL,
  ms            integer NOT NULL,
  at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, connection_id) REFERENCES integration_connection (tenant_id, id)
);
CREATE INDEX integration_call_conn ON integration_call (tenant_id, connection_id, at DESC);

-- Answers to the questions guests ask (parking, Wi-Fi, breakfast...), written by managers; for one branch or all (property_id NULL)
CREATE TABLE faq_entry (
  tenant_id   uuid NOT NULL REFERENCES tenant(id),
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id uuid,
  question_en text NOT NULL CHECK (length(btrim(question_en)) BETWEEN 3 AND 300),
  answer_en   text NOT NULL CHECK (length(btrim(answer_en)) BETWEEN 2 AND 1500),
  question_ur text CHECK (question_ur IS NULL OR length(question_ur) <= 300),
  answer_ur   text CHECK (answer_ur IS NULL OR length(answer_ur) <= 1500),
  tags        text[] NOT NULL DEFAULT '{}',
  sort_order  integer NOT NULL DEFAULT 0,
  active      boolean NOT NULL DEFAULT true,
  updated_by  uuid NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, updated_by) REFERENCES staff_user (tenant_id, id)
);

-- A guest asked the voice agent for a call back; the team works through them
CREATE TABLE callback_request (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id   uuid NOT NULL,
  connection_id uuid,
  name          text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 120),
  phone         text NOT NULL CHECK (phone ~ '^\+?[0-9]{7,15}$'),
  topic         text NOT NULL CHECK (length(btrim(topic)) BETWEEN 2 AND 500),
  preferred_time text CHECK (preferred_time IS NULL OR length(preferred_time) <= 120),
  arrival       date,
  departure     date,
  guests        integer CHECK (guests IS NULL OR guests BETWEEN 1 AND 50),
  language      text CHECK (language IS NULL OR language IN ('en','ur')),
  status        text NOT NULL DEFAULT 'NEW' CHECK (status IN ('NEW','DONE','CANCELLED')),
  outcome       text CHECK (outcome IS NULL OR length(outcome) <= 500),
  done_by       uuid,
  done_at       timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, connection_id) REFERENCES integration_connection (tenant_id, id),
  FOREIGN KEY (tenant_id, done_by) REFERENCES staff_user (tenant_id, id),
  CHECK (departure IS NULL OR arrival IS NULL OR departure > arrival)
);
CREATE INDEX callback_request_open ON callback_request (tenant_id, property_id, status, created_at DESC);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['integration_connection','integration_token','integration_call','faq_entry','callback_request'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON integration_connection, integration_token, callback_request TO hos_app;
GRANT SELECT, INSERT ON integration_call TO hos_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON faq_entry TO hos_app;
