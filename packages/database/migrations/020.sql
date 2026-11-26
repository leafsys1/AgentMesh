ALTER TABLE organization_repositories ADD COLUMN readme_branch text;
ALTER TABLE project_repositories ADD COLUMN readme_branch text;
ALTER TABLE repository_git_sync ADD COLUMN readmes jsonb;

CREATE INDEX reservations_history ON reservations(start_at DESC,id DESC);
