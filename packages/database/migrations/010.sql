ALTER TABLE knowledge ADD COLUMN authored_on date;
ALTER TABLE knowledge ALTER COLUMN task_id DROP NOT NULL;
ALTER TABLE knowledge ADD CONSTRAINT knowledge_standalone_manual
  CHECK (task_id IS NOT NULL OR (
    authored_on IS NOT NULL AND kind='wiki' AND visibility='private'
    AND binding_id IS NULL AND checkpoint_id IS NULL
    AND daily_sources IS NULL AND source_refs='[]'::jsonb
  ));
