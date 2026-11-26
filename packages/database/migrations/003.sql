CREATE TABLE mcp_token_activity (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  token_id uuid NOT NULL REFERENCES access_tokens(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  category text NOT NULL CHECK (category IN ('access','request')),
  operation text NOT NULL,
  tool_name text,
  client_name text,
  client_version text,
  http_status smallint NOT NULL,
  result_code text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX mcp_token_activity_feed ON mcp_token_activity(token_id,category,id DESC);

CREATE TABLE mcp_token_clients (
  token_id uuid NOT NULL REFERENCES access_tokens(id) ON DELETE CASCADE,
  client_name text NOT NULL,
  client_version text NOT NULL,
  first_seen_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  connections integer NOT NULL,
  PRIMARY KEY (token_id,client_name,client_version)
);
