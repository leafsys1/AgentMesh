CREATE TABLE memory_activity (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  member_id text NOT NULL REFERENCES members(id),
  token_id uuid REFERENCES access_tokens(id) ON DELETE SET NULL,
  task_id uuid REFERENCES tasks(id) ON DELETE SET NULL,
  knowledge_id uuid,
  checkpoint_id uuid,
  request_id uuid NOT NULL,
  operation text NOT NULL CHECK (operation IN ('retain','recall','forget')),
  channel text NOT NULL CHECK (channel IN ('worker','api','compatible','mcp','web')),
  result text NOT NULL CHECK (result IN ('submitted','indexed','retry','failed','skipped','removed','hit','miss','unavailable','rejected')),
  result_code text,
  backend_state text,
  hits integer,
  semantic_hits integer,
  client_name text,
  client_version text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX memory_activity_member_feed ON memory_activity(member_id,id DESC);
