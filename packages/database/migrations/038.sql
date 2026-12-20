-- Dynamic Autonomous Task Splitting, Backup Delegate Pools & A2A Capability Relay (v1.3.100)
ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS parent_branch_key text;
ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS allow_split boolean NOT NULL DEFAULT false;
ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS max_splits integer NOT NULL DEFAULT 2;
ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS scope_contract text NOT NULL DEFAULT '';
ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS termination_criteria text NOT NULL DEFAULT '';
ALTER TABLE tuning_branches ADD COLUMN IF NOT EXISTS backup_delegates_json jsonb NOT NULL DEFAULT '[]'::jsonb;

CREATE INDEX IF NOT EXISTS idx_tuning_branches_parent ON tuning_branches(workflow_id, parent_branch_key);

ALTER TABLE tuning_waits ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'question';
ALTER TABLE tuning_waits ADD COLUMN IF NOT EXISTS metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE tuning_codexweb_grants DROP CONSTRAINT IF EXISTS tuning_codexweb_grants_scope_kind_check;
ALTER TABLE tuning_codexweb_grants ADD CONSTRAINT tuning_codexweb_grants_scope_kind_check
  CHECK (scope_kind IN ('branch','oversight','backup_pool'));
