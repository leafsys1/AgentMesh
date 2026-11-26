CREATE TABLE knowledge_attachments (
  knowledge_id uuid PRIMARY KEY REFERENCES knowledge(id) ON DELETE CASCADE,
  filename text NOT NULL,
  format text NOT NULL CHECK (format IN ('markdown','html','pdf','word','powerpoint')),
  bytes integer NOT NULL CHECK (bytes BETWEEN 1 AND 16777216),
  content bytea NOT NULL,
  preview_state text NOT NULL CHECK (preview_state IN ('ready','pending','failed')),
  preview_pdf bytea,
  CHECK (octet_length(content)=bytes),
  CHECK (preview_pdf IS NULL OR (format IN ('word','powerpoint') AND preview_state='ready'))
);
CREATE TABLE daily_notice_reads (
  job_id uuid REFERENCES jobs(id) ON DELETE CASCADE,
  member_id text REFERENCES members(id) ON DELETE CASCADE,
  read_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(job_id,member_id)
);
INSERT INTO daily_notice_reads(job_id,member_id)
SELECT j.id,m.id FROM jobs j JOIN members m ON m.id=j.payload->>'member_id'
WHERE j.kind='daily_compilation' AND j.state IN ('done','failed') AND j.finished_at IS NOT NULL;
CREATE INDEX jobs_daily_member_finished ON jobs((payload->>'member_id'),finished_at DESC)
  WHERE kind='daily_compilation' AND state IN ('done','failed','skipped');
CREATE INDEX knowledge_project_memory ON knowledge(task_id,created_at DESC,id DESC)
  WHERE kind='memory' AND state<>'withdrawn' AND index_state='indexed';
