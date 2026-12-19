-- 0089 The "Connect" login for outside apps (MCP authorization, OAuth 2.1 with PKCE): an app registers itself, sends a manager to Stay360 to sign in and approve,
-- and gets short-lived tokens bound to that approval. Clients and pending requests exist before any business is chosen, so they are not tenant data;
-- the one-time code that follows an approval is.
CREATE TABLE oauth_client (
  client_id     text PRIMARY KEY CHECK (length(client_id) BETWEEN 20 AND 80),
  client_name   text NOT NULL CHECK (length(btrim(client_name)) BETWEEN 1 AND 100),
  redirect_uris text[] NOT NULL CHECK (cardinality(redirect_uris) BETWEEN 1 AND 5),
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz
);
CREATE TABLE oauth_request (
  id             text PRIMARY KEY CHECK (length(id) BETWEEN 30 AND 80),
  client_id      text NOT NULL REFERENCES oauth_client(client_id),
  redirect_uri   text NOT NULL CHECK (length(redirect_uri) <= 500),
  state          text CHECK (state IS NULL OR length(state) <= 500),
  code_challenge text NOT NULL CHECK (code_challenge ~ '^[A-Za-z0-9_-]{43}$'),
  scopes         text[] NOT NULL,
  resource       text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL,
  used_at        timestamptz
);
CREATE INDEX oauth_request_expiry ON oauth_request (expires_at);
CREATE TABLE oauth_code (
  tenant_id      uuid NOT NULL REFERENCES tenant(id),
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  code_hash      bytea NOT NULL UNIQUE,
  connection_id  uuid NOT NULL,
  client_id      text NOT NULL REFERENCES oauth_client(client_id),
  redirect_uri   text NOT NULL,
  code_challenge text NOT NULL,
  expires_at     timestamptz NOT NULL,
  used_at        timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, connection_id) REFERENCES integration_connection (tenant_id, id)
);
ALTER TABLE oauth_code ENABLE ROW LEVEL SECURITY; ALTER TABLE oauth_code FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON oauth_code USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON oauth_client, oauth_request, oauth_code TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON oauth_client, oauth_request, oauth_code TO hos_app;
GRANT DELETE ON oauth_request TO hos_app;
