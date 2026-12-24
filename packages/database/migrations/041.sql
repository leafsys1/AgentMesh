-- Standalone managed CodexWeb mode and independent single-key direct login (admin-only)

ALTER TABLE agents
  ADD COLUMN IF NOT EXISTS standalone boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS direct_login_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS direct_owner_email text,
  ADD COLUMN IF NOT EXISTS direct_login_key_hash text,
  ADD COLUMN IF NOT EXISTS direct_login_secret text,
  ADD COLUMN IF NOT EXISTS direct_login_emailed_at timestamptz;

CREATE TABLE IF NOT EXISTS agent_direct_leases (
  lease_hash text PRIMARY KEY,
  agent_id uuid NOT NULL REFERENCES agents ON DELETE CASCADE,
  key_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '12 hours'
);

CREATE INDEX IF NOT EXISTS agent_direct_leases_agent_idx ON agent_direct_leases(agent_id);
CREATE INDEX IF NOT EXISTS agent_direct_leases_expires_idx ON agent_direct_leases(expires_at);
