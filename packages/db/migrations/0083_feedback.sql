-- 0083 Feedback and issue reports from staff, with a resolution flow: sent -> acknowledged -> in progress -> (needs info) -> fixed -> confirmed/closed by the person who reported it.
INSERT INTO permission (key, description) VALUES ('feedback.manage', 'See every feedback and issue report, answer it, assign it and move it through the resolution steps') ON CONFLICT (key) DO NOTHING;
CREATE TABLE feedback_ticket (
  tenant_id    uuid NOT NULL REFERENCES tenant(id),
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  seq          integer NOT NULL CHECK (seq > 0),
  kind         text NOT NULL CHECK (kind IN ('BUG','ISSUE','QUESTION','IDEA')),
  title        text NOT NULL CHECK (length(btrim(title)) BETWEEN 3 AND 160),
  details      text NOT NULL CHECK (length(btrim(details)) BETWEEN 3 AND 4000),
  severity     text NOT NULL DEFAULT 'NORMAL' CHECK (severity IN ('LOW','NORMAL','HIGH','BLOCKING')),
  status       text NOT NULL DEFAULT 'NEW' CHECK (status IN ('NEW','ACKNOWLEDGED','IN_PROGRESS','NEEDS_INFO','FIXED','CLOSED','WONT_FIX','DUPLICATE','REOPENED')),
  property_id  uuid,
  page         text CHECK (page IS NULL OR length(page) <= 300),
  context      jsonb NOT NULL DEFAULT '{}',
  reporter_id  uuid NOT NULL,
  assignee_id  uuid,
  resolution   text CHECK (resolution IS NULL OR length(resolution) <= 2000),
  duplicate_of uuid,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  resolved_at  timestamptz,
  closed_at    timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, seq),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, reporter_id) REFERENCES staff_user (tenant_id, id),
  FOREIGN KEY (tenant_id, assignee_id) REFERENCES staff_user (tenant_id, id)
);
CREATE INDEX feedback_ticket_status ON feedback_ticket (tenant_id, status, created_at);
CREATE INDEX feedback_ticket_reporter ON feedback_ticket (tenant_id, reporter_id, created_at DESC);
CREATE TABLE feedback_event (
  tenant_id  uuid NOT NULL REFERENCES tenant(id),
  id         uuid NOT NULL DEFAULT gen_random_uuid(),
  ticket_id  uuid NOT NULL,
  kind       text NOT NULL CHECK (kind IN ('CREATED','COMMENT','NOTE','STATUS','ASSIGN')),
  actor_id   uuid NOT NULL,
  body       text CHECK (body IS NULL OR length(body) <= 4000),
  from_status text,
  to_status  text,
  internal   boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, ticket_id) REFERENCES feedback_ticket (tenant_id, id),
  FOREIGN KEY (tenant_id, actor_id) REFERENCES staff_user (tenant_id, id)
);
CREATE INDEX feedback_event_ticket ON feedback_event (tenant_id, ticket_id, created_at);
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['feedback_ticket','feedback_event'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON feedback_ticket TO hos_app;
GRANT SELECT, INSERT ON feedback_event TO hos_app;
