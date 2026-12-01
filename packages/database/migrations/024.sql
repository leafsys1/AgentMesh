CREATE TABLE agents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id text NOT NULL REFERENCES members,
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('managed','external')),
  state text NOT NULL CHECK (state IN ('provisioning','ready','failed')),
  external_url text,
  login_secret text NOT NULL,
  task_token_id uuid REFERENCES access_tokens,
  task_secret text,
  upstream_port integer CHECK (upstream_port BETWEEN 1 AND 65535),
  failure text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind='external')=(external_url IS NOT NULL)),
  CHECK (kind='managed' OR (state='ready' AND upstream_port IS NULL AND task_token_id IS NULL)),
  CHECK (kind='external' OR state<>'ready' OR upstream_port IS NOT NULL)
);
CREATE INDEX agents_owner_idx ON agents(owner_id,created_at DESC);
CREATE UNIQUE INDEX agents_upstream_idx ON agents(upstream_port) WHERE upstream_port IS NOT NULL;

CREATE TABLE agent_access (
  ticket_hash text PRIMARY KEY,
  agent_id uuid NOT NULL REFERENCES agents ON DELETE CASCADE,
  session_hash text NOT NULL REFERENCES web_sessions ON DELETE CASCADE,
  ticket_expires timestamptz NOT NULL DEFAULT now()+interval '60 seconds',
  lease_hash text UNIQUE
);
CREATE INDEX agent_access_session_idx ON agent_access(session_hash);
