ALTER TABLE knowledge ADD COLUMN hindsight_layout text NOT NULL DEFAULT 'source',
  ADD CONSTRAINT knowledge_hindsight_layout CHECK (
    hindsight_layout='source'
    OR (kind='memory' AND task_id IS NOT NULL AND hindsight_layout IN ('task','task_with_legacy'))
  );
