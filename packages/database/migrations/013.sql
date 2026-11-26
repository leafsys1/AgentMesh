ALTER TABLE knowledge ADD COLUMN published_group_id uuid REFERENCES groups(id) ON DELETE SET NULL;
ALTER TABLE knowledge ADD CONSTRAINT knowledge_group_publication_scope CHECK (
  published_group_id IS NULL OR (task_id IS NULL AND authored_on IS NOT NULL AND kind='wiki' AND visibility='private' AND state='published')
);
CREATE INDEX knowledge_published_group ON knowledge(published_group_id,created_at DESC) WHERE published_group_id IS NOT NULL;
ALTER TABLE reports ADD COLUMN draft_group_id uuid REFERENCES groups(id) ON DELETE SET NULL;
