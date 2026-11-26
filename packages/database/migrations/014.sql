CREATE TABLE knowledge_folders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  member_id text REFERENCES members(id) ON DELETE CASCADE,
  parent_id uuid REFERENCES knowledge_folders(id),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (member_id,parent_id,name)
);
CREATE UNIQUE INDEX knowledge_folders_system ON knowledge_folders ((member_id IS NULL)) WHERE member_id IS NULL;
INSERT INTO knowledge_folders(member_id,parent_id,name) VALUES(NULL,NULL,'团队任务');
ALTER TABLE knowledge ADD COLUMN folder_id uuid REFERENCES knowledge_folders(id) ON DELETE SET NULL;
UPDATE knowledge SET folder_id=(SELECT id FROM knowledge_folders WHERE member_id IS NULL) WHERE daily_sources IS NOT NULL;
CREATE INDEX knowledge_folder_timeline ON knowledge(folder_id,created_at DESC,id DESC) WHERE state<>'withdrawn';
ALTER TABLE project_repositories ADD COLUMN general boolean NOT NULL DEFAULT false;
