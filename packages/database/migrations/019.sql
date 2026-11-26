ALTER TABLE organization_repositories ADD COLUMN share_git_metadata boolean NOT NULL DEFAULT false;
ALTER TABLE project_repositories ADD COLUMN share_git_metadata boolean NOT NULL DEFAULT false;

CREATE TABLE repository_git_sync (
  repository text PRIMARY KEY,
  state text NOT NULL CHECK (state IN ('ready','restricted','error')),
  is_public boolean NOT NULL DEFAULT false,
  checked_at timestamptz NOT NULL DEFAULT now(),
  synced_at timestamptz,
  signature text,
  snapshot jsonb
);
