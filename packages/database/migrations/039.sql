-- Private DockerHub Registry per-member encrypted accounts & image catalog metadata (v1.3.107)

CREATE TABLE IF NOT EXISTS dockerhub_accounts (
  member_id text PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE,
  username text NOT NULL UNIQUE,
  sealed_password text NOT NULL,
  sync_state text NOT NULL DEFAULT 'pending' CHECK (sync_state IN ('synced', 'pending', 'error', 'revoked')),
  sync_error text,
  synced_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS dockerhub_images (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  repository text NOT NULL,
  tag text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'published')),
  description text NOT NULL DEFAULT '',
  source_image text NOT NULL DEFAULT '',
  architecture text NOT NULL DEFAULT '',
  hardware_target text NOT NULL DEFAULT '',
  framework_stack text NOT NULL DEFAULT '',
  model_target text NOT NULL DEFAULT '',
  task_ref text NOT NULL DEFAULT '',
  usage_notes text NOT NULL DEFAULT '',
  tags_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  digest text,
  size_bytes bigint,
  registry_created_at timestamptz,
  created_by text REFERENCES members(id),
  updated_by text REFERENCES members(id),
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(repository, tag)
);

CREATE INDEX IF NOT EXISTS idx_dockerhub_images_status_updated ON dockerhub_images(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_dockerhub_images_repo ON dockerhub_images(repository, tag);
