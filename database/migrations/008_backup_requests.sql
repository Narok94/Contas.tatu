CREATE TABLE IF NOT EXISTS finance_v2.backup_requests (
 id uuid PRIMARY KEY, name text NOT NULL, actor_id uuid NOT NULL REFERENCES finance_v2.app_users(id),
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 result text NOT NULL CHECK (result IN ('requested','pending','finished','failed','unknown')),
 snapshot_id text, operations jsonb NOT NULL DEFAULT '[]'
);
CREATE UNIQUE INDEX IF NOT EXISTS backup_one_active ON finance_v2.backup_requests ((true))
 WHERE result IN ('requested','pending','unknown');
