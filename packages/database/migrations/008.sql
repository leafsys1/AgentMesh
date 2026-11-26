ALTER TABLE reports ADD COLUMN daily_sources jsonb;
ALTER TABLE knowledge ADD COLUMN daily_sources jsonb;
CREATE INDEX checkpoints_member_day ON checkpoints(member_id,created_at);
CREATE INDEX knowledge_member_day ON knowledge(member_id,created_at) WHERE kind='memory';
CREATE INDEX daily_job_owner ON jobs ((payload->>'member_id'),created_at DESC) WHERE kind='daily_compilation';
