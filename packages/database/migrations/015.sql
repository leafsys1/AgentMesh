CREATE TABLE organization_repositories (
  repository text PRIMARY KEY,
  label text NOT NULL,
  notes text NOT NULL DEFAULT '',
  member_id text NOT NULL REFERENCES members,
  version integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Promote the link only. Metadata approved for a project remains at that scope.
INSERT INTO organization_repositories(repository,label,member_id,updated_at)
SELECT DISTINCT ON (repository) repository,repository,member_id,updated_at
FROM project_repositories WHERE general ORDER BY repository,updated_at DESC,project_id;
