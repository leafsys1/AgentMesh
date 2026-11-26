ALTER TABLE repository_git_sync ADD COLUMN mirror jsonb;
ALTER TABLE organization_repositories ADD COLUMN share_mirror boolean NOT NULL DEFAULT false;
ALTER TABLE project_repositories ADD COLUMN share_mirror boolean NOT NULL DEFAULT false;
