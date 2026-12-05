CREATE TABLE IF NOT EXISTS finance_v2.mcp_oauth_grants (
  token_hash text PRIMARY KEY,
  resource text NOT NULL,
  user_id uuid NOT NULL REFERENCES finance_v2.app_users(id) ON DELETE CASCADE,
  password_version integer NOT NULL,
  kind text NOT NULL CHECK (kind IN ('code', 'access', 'refresh')),
  challenge text,
  expires_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS mcp_oauth_expiry ON finance_v2.mcp_oauth_grants(expires_at);

CREATE TABLE IF NOT EXISTS finance_v2.mcp_purchase_drafts (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES finance_v2.app_users(id) ON DELETE CASCADE,
  expense jsonb NOT NULL,
  revision text NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '15 minutes')
);

CREATE INDEX IF NOT EXISTS mcp_purchase_drafts_expiry ON finance_v2.mcp_purchase_drafts(expires_at);
