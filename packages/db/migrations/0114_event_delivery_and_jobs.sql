-- 0114 Events that reach their readers, and background jobs that can be seen.
-- A failed event waits longer after each try instead of being tried again at once.
ALTER TABLE outbox_event ADD COLUMN next_attempt_at timestamptz NOT NULL DEFAULT now();
-- "is an earlier event of the same thing still waiting?" (events of one booking are delivered in order)
CREATE INDEX outbox_pending_aggregate_idx ON outbox_event (tenant_id, aggregate_type, aggregate_id, seq) WHERE published_at IS NULL AND dead_lettered_at IS NULL;
-- the clean-up of delivered events, and the list of events that gave up
CREATE INDEX outbox_published_idx ON outbox_event (published_at) WHERE published_at IS NOT NULL;
CREATE INDEX outbox_parked_idx ON outbox_event (dead_lettered_at) WHERE dead_lettered_at IS NOT NULL;

-- One row per background job: who is running it now, and how it last went. Platform table: no tenant, no guest or hotel data. Only the platform role may use it.
CREATE TABLE platform_job (
  name            text PRIMARY KEY,
  leased_by       text,
  leased_until    timestamptz,
  last_started_at timestamptz,
  last_success_at timestamptz,
  last_error_at   timestamptz,
  last_error      text,
  failures        integer NOT NULL DEFAULT 0,        -- in a row, since the last success
  last_result     jsonb,
  created_at      timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON platform_job FROM PUBLIC, hos_app;
GRANT SELECT, INSERT, UPDATE ON platform_job TO hos_admin;
