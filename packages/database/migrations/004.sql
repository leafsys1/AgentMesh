CREATE TABLE project_repositories (
  project_id uuid NOT NULL REFERENCES projects,
  repository text NOT NULL,
  label text NOT NULL,
  notes text NOT NULL DEFAULT '',
  member_id text NOT NULL REFERENCES members,
  version integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id,repository)
);

CREATE TABLE task_git_commits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id uuid NOT NULL REFERENCES tasks,
  member_id text NOT NULL REFERENCES members,
  binding_id uuid REFERENCES bindings,
  repository text NOT NULL,
  sha text NOT NULL CHECK (sha ~ '^[a-f0-9]{40}$'),
  branch text,
  committed_at timestamptz NOT NULL,
  note text NOT NULL DEFAULT '',
  source text NOT NULL CHECK (source IN ('web','mcp')),
  created_at timestamptz NOT NULL DEFAULT now(),
  withdrawn_at timestamptz
);

CREATE UNIQUE INDEX task_git_commit_identity ON task_git_commits(task_id,member_id,binding_id,repository,sha)
  NULLS NOT DISTINCT WHERE withdrawn_at IS NULL;
CREATE INDEX task_git_commit_date ON task_git_commits(task_id,committed_at DESC) WHERE withdrawn_at IS NULL;
