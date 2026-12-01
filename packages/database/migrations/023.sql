CREATE TABLE result_cards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  member_id text NOT NULL REFERENCES members,
  project_name text NOT NULL,
  testers text NOT NULL,
  source_kind text NOT NULL CHECK (source_kind IN ('task','upload','github')),
  task_id uuid REFERENCES tasks ON DELETE CASCADE,
  github_url text,
  github_mirrored boolean NOT NULL DEFAULT false,
  source_bindings uuid[] NOT NULL DEFAULT '{}',
  sources jsonb NOT NULL DEFAULT '[]',
  generated jsonb,
  manual jsonb NOT NULL DEFAULT '{}',
  generation integer NOT NULL DEFAULT 0,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((source_kind='task')=(task_id IS NOT NULL)),
  CHECK ((source_kind='github')=(github_url IS NOT NULL))
);
CREATE INDEX result_cards_member ON result_cards(member_id,updated_at DESC,id DESC);

CREATE TABLE result_card_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  result_id uuid NOT NULL REFERENCES result_cards ON DELETE CASCADE,
  position integer NOT NULL CHECK (position BETWEEN 0 AND 7),
  filename text NOT NULL,
  bytes integer NOT NULL CHECK (bytes BETWEEN 1 AND 16777216),
  content bytea,
  sha256 text,
  UNIQUE(result_id,position),
  CHECK ((content IS NULL)=(sha256 IS NULL)),
  CHECK (content IS NULL OR octet_length(content)=bytes)
);
