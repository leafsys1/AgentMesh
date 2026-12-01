ALTER TABLE knowledge ADD COLUMN organization_memory boolean NOT NULL DEFAULT false;
ALTER TABLE knowledge ADD CONSTRAINT knowledge_organization_memory_source CHECK (
  NOT organization_memory OR (
    task_id IS NULL AND binding_id IS NULL AND checkpoint_id IS NULL AND kind='wiki' AND
    authored_on IS NOT NULL AND daily_sources IS NULL AND source_refs='[]'::jsonb AND hindsight_layout='source'
    AND state IN ('published','withdrawn')
  )
);
