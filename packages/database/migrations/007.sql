ALTER TABLE checkpoints ADD COLUMN delivery_manifest jsonb;
CREATE INDEX checkpoints_delivery_recent ON checkpoints(created_at DESC,id) WHERE delivery_manifest IS NOT NULL;

ALTER TABLE task_git_commits DROP CONSTRAINT task_git_commits_source_check;
ALTER TABLE task_git_commits ADD CONSTRAINT task_git_commits_source_check
  CHECK (source IN ('web','mcp','hindsight'));

ALTER TABLE memory_activity DROP CONSTRAINT memory_activity_operation_check;
ALTER TABLE memory_activity ADD CONSTRAINT memory_activity_operation_check
  CHECK (operation IN ('retain','recall','forget','reconcile'));
ALTER TABLE memory_activity DROP CONSTRAINT memory_activity_result_check;
ALTER TABLE memory_activity ADD CONSTRAINT memory_activity_result_check
  CHECK (result IN ('submitted','indexed','retry','failed','skipped','removed','hit','miss','unavailable','rejected','recovered'));
